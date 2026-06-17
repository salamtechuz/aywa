import "server-only";

import { db } from "@/lib/db";
import { nextSalesOrderNumber } from "@/lib/sales/queries";
import { hashPayload } from "../hash";
import type { EntityMapper, OdooClient, SelfInboundCtx } from "../types";

// aywa SalesOrder <-> Odoo sale.order. TWO-WAY.
//
// OUTBOUND: resolves the customer (partner_id) and each line's product
// (product_id) via OdooLink, pushing those dependencies to Odoo first if they
// aren't linked yet (see OutboundCtx.odooIdFor). The aywa order number is
// stamped onto Odoo's client_order_ref, which doubles as the dedup key.
//
// INBOUND (aywaApply): pulls the order header, resolves partner_id -> aywa
// Contact and each sale.order.line's product -> aywa Product (auto-pulling them
// first via localIdForOdoo), then upserts the SalesOrder and replaces its
// lines. A brand-new Odoo order gets an aywa number generated for it; an order
// that originated in aywa is re-matched by client_order_ref.

type OrderLineLocal = {
  productId: string | null;
  description: string;
  quantity: number;
  unitPrice: number;
  discount: number;
};

type OrderLocal = {
  id: string;
  workspaceId: string;
  number: string;
  customerId: string | null;
  status: string;
  orderDate: Date;
  notes: string | null;
  lines: OrderLineLocal[];
};

// aywa status -> Odoo sale.order.state. state is a stored selection and is
// ORM-writable; we mirror status rather than driving Odoo's confirm workflow.
const STATE_BY_STATUS: Record<string, string> = {
  DRAFT: "draft",
  SENT: "sent",
  CONFIRMED: "sale",
  DELIVERED: "sale",
  INVOICED: "sale",
  CANCELLED: "cancel",
};

// Odoo stores datetimes as naive UTC "YYYY-MM-DD HH:MM:SS".
function odooDateTime(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

// Odoo sale.order.state -> aywa status (inbound). Odoo has no DELIVERED/INVOICED
// state, so a confirmed sale maps to CONFIRMED.
const STATUS_BY_STATE: Record<string, string> = {
  draft: "DRAFT",
  sent: "SENT",
  sale: "CONFIRMED",
  done: "CONFIRMED",
  cancel: "CANCELLED",
};

// Parse Odoo's naive-UTC "YYYY-MM-DD HH:MM:SS" into a Date.
function parseOdooDate(v: unknown): Date | null {
  if (typeof v !== "string" || !v) return null;
  const d = new Date(v.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? null : d;
}

// Odoo note fields can contain HTML; aywa notes are plain text.
function stripHtml(s: string): string {
  return s.replace(/<[^>]*>/g, "").trim();
}

// A many2one comes back as [id, "name"] or false.
function m2oId(v: unknown): number | null {
  return Array.isArray(v) && typeof v[0] === "number" ? v[0] : null;
}

// sale.order.line.product_uom is required. Product lines auto-compute it from
// the product on create (Odoo 16+), but free-text lines (no product) need one
// explicitly — resolve the base "Units" UoM once per push, lazily.
async function unitsUomId(client: OdooClient): Promise<number | null> {
  try {
    const id = await client.callKw("ir.model.data", "xmlid_to_res_id", [
      "uom.product_uom_unit",
    ]);
    if (typeof id === "number" && id) return id;
  } catch {
    // fall through to a generic lookup
  }
  try {
    const hits = await client.searchRead("uom.uom", [], ["id"], { limit: 1, order: "id" });
    const id = hits[0]?.id;
    if (typeof id === "number") return id;
  } catch {
    // give up — product-less lines may then error and be caught per-order
  }
  return null;
}

const WITH_LINES = { lines: { orderBy: { position: "asc" as const } } };

export const salesOrderMapper: EntityMapper<OrderLocal> = {
  entityType: "order",
  odooModel: "sale.order",
  label: "Sales orders",
  pull: true, // two-way: inbound handled by aywaApply below
  odooFields: [
    "id",
    "name",
    "client_order_ref",
    "partner_id",
    "state",
    "date_order",
    "note",
    "amount_total",
    "write_date",
  ],

  async aywaGet(workspaceId, localId) {
    return db.salesOrder.findFirst({
      where: { id: localId, workspaceId },
      include: WITH_LINES,
    });
  },

  async aywaList(workspaceId) {
    return db.salesOrder.findMany({
      where: { workspaceId },
      include: WITH_LINES,
      orderBy: { updatedAt: "asc" },
      take: 500,
    });
  },

  // Dedup by the aywa order number we stamp on client_order_ref, so a re-run of
  // backfill links to the existing Odoo order instead of duplicating it.
  async matchOdoo(client, local) {
    const hits = await client.searchRead(
      "sale.order",
      [["client_order_ref", "=", local.number]],
      ["id"],
      { limit: 1 },
    );
    const id = hits[0]?.id;
    return typeof id === "number" ? id : null;
  },

  async buildOutbound(ctx, local) {
    const partnerId = await ctx.odooIdFor("contact", local.customerId);
    // sale.order can't be created without a customer — skip until resolvable.
    if (!partnerId && ctx.mode === "create") return null;

    let unitsUom: number | null | undefined; // undefined = not yet resolved
    const lineCmds: unknown[] = [];
    for (const ln of local.lines) {
      const vals: Record<string, unknown> = {
        name: ln.description || "Line",
        product_uom_qty: ln.quantity,
        price_unit: ln.unitPrice,
        discount: ln.discount,
      };
      const productId = await ctx.odooIdFor("product", ln.productId);
      if (productId) {
        vals.product_id = productId;
      } else {
        if (unitsUom === undefined) unitsUom = await unitsUomId(ctx.client);
        if (unitsUom) vals.product_uom = unitsUom;
      }
      lineCmds.push([0, 0, vals]);
    }
    // On update, clear Odoo's existing lines first, then recreate them — an
    // idempotent full replace (aywa is the source of truth for line content).
    const orderLine = ctx.mode === "update" ? [[5, 0, 0], ...lineCmds] : lineCmds;

    const payload: Record<string, unknown> = {
      client_order_ref: local.number,
      state: STATE_BY_STATUS[local.status] ?? "draft",
      note: local.notes || false,
      date_order: odooDateTime(local.orderDate),
      order_line: orderLine,
    };
    if (partnerId) payload.partner_id = partnerId;
    return payload;
  },

  // INBOUND: Odoo sale.order -> aywa SalesOrder (+ lines). Self-managed: fetches
  // the lines, reverse-resolves customer/products, echo-guards and saves the link.
  async aywaApply(ctx: SelfInboundCtx, rec) {
    const { workspaceId, client, odooId } = ctx;
    const header =
      rec ??
      (
        await client.searchRead("sale.order", [["id", "=", odooId]], salesOrderMapper.odooFields, {
          limit: 1,
        })
      )[0];
    if (!header) return;

    // Customer: partner_id -> aywa Contact (auto-pulled if not linked yet).
    const customerId = await ctx.localIdForOdoo("contact", m2oId(header.partner_id));

    // Lines: pull sale.order.line for this order, resolve each product (the line
    // points at product.product, so map via its product_template_id).
    const odooLines = await client.searchRead(
      "sale.order.line",
      [["order_id", "=", odooId]],
      [
        "product_template_id",
        "name",
        "product_uom_qty",
        "price_unit",
        "discount",
        "display_type",
      ],
      { order: "sequence, id" },
    );
    const lines: {
      productId: string | null;
      description: string;
      quantity: number;
      unitPrice: number;
      discount: number;
      position: number;
    }[] = [];
    let pos = 0;
    for (const ln of odooLines) {
      if (ln.display_type) continue; // skip section / note lines
      const productId = await ctx.localIdForOdoo("product", m2oId(ln.product_template_id));
      lines.push({
        productId,
        description: typeof ln.name === "string" && ln.name ? ln.name : "Line",
        quantity: Number(ln.product_uom_qty) || 0,
        unitPrice: Number(ln.price_unit) || 0,
        discount: Number(ln.discount) || 0,
        position: pos++,
      });
    }

    const status = STATUS_BY_STATE[String(header.state)] ?? "DRAFT";
    const orderDate = parseOdooDate(header.date_order);
    const notes =
      typeof header.note === "string" && header.note ? stripHtml(header.note) : null;
    const amount = Number(header.amount_total) || 0;
    const clientRef =
      typeof header.client_order_ref === "string" && header.client_order_ref
        ? header.client_order_ref
        : null;

    // Echo guard: skip if nothing changed since the last sync.
    const hash = hashPayload({ customerId, status, amount, notes, orderDate: orderDate?.toISOString() ?? null, lines });
    const link = await ctx.getLink();
    if (link && link.contentHash === hash) return;

    // Find the aywa order: by link, else by client_order_ref == aywa number.
    let localId = link?.localId ?? null;
    if (!localId && clientRef) {
      const match = await db.salesOrder.findFirst({
        where: { workspaceId, number: clientRef },
        select: { id: true },
      });
      localId = match?.id ?? null;
    }

    const headerData = {
      customerId,
      status,
      amount,
      notes,
      ...(orderDate ? { orderDate } : {}),
    };

    if (localId) {
      await db.salesOrder.update({ where: { id: localId }, data: headerData });
      await db.salesOrderLine.deleteMany({ where: { orderId: localId } });
      if (lines.length) {
        await db.salesOrderLine.createMany({
          data: lines.map((l) => ({ ...l, orderId: localId as string })),
        });
      }
    } else {
      const number = clientRef ?? (await nextSalesOrderNumber(workspaceId));
      const created = await db.salesOrder.create({
        data: { workspaceId, number, ...headerData, lines: { create: lines } },
      });
      localId = created.id;
    }

    await ctx.saveLink(localId, hash);
  },
};
