import "server-only";

import { db } from "@/lib/db";
import { nextPurchaseOrderNumber } from "@/lib/purchase/queries";
import { hashPayload } from "../hash";
import type { EntityMapper, OdooClient, SelfInboundCtx } from "../types";

// aywa PurchaseOrder <-> Odoo purchase.order. TWO-WAY, the buying-side mirror
// of the sales-order mapper.
//
// OUTBOUND: vendor (partner_id) and each line's product (product_id) resolved
// via OdooLink, pushed first if needed. The aywa PO number is stamped on Odoo's
// `origin` (Source Document), which doubles as the dedup key.
//
// INBOUND (aywaApply): pulls the PO header + purchase.order.line, resolves the
// vendor (creating an aywa Vendor from the Odoo partner if not linked yet) and
// each line's product, then upserts the PurchaseOrder and replaces its lines.

type PoLineLocal = {
  productId: string | null;
  description: string;
  quantity: number;
  unitCost: number;
};

type PoLocal = {
  id: string;
  workspaceId: string;
  number: string;
  vendorId: string | null;
  status: string;
  orderDate: Date;
  expectedDate: Date | null;
  lines: PoLineLocal[];
};

// aywa status -> Odoo purchase.order.state (stored selection, ORM-writable).
const STATE_BY_STATUS: Record<string, string> = {
  DRAFT: "draft",
  RFQ_SENT: "sent",
  APPROVED: "purchase",
  RECEIVED: "purchase",
  BILLED: "purchase",
  CANCELLED: "cancel",
};

// Odoo stores datetimes as naive UTC "YYYY-MM-DD HH:MM:SS".
function odooDateTime(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

// Odoo purchase.order.state -> aywa status (inbound).
const STATUS_BY_STATE: Record<string, string> = {
  draft: "DRAFT",
  sent: "RFQ_SENT",
  "to approve": "RFQ_SENT",
  purchase: "APPROVED",
  done: "APPROVED",
  cancel: "CANCELLED",
};

function parseOdooDate(v: unknown): Date | null {
  if (typeof v !== "string" || !v) return null;
  const d = new Date(v.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? null : d;
}

// A many2one comes back as [id, "name"] or false.
function m2oId(v: unknown): number | null {
  return Array.isArray(v) && typeof v[0] === "number" ? v[0] : null;
}

// Resolve an Odoo partner to an aywa Vendor, creating one (and its OdooLink) if
// it isn't linked yet. The vendor entity is outbound-only, so we can't rely on
// localIdForOdoo to pull it — we materialise it here from the partner record.
async function vendorLocalId(
  workspaceId: string,
  client: OdooClient,
  partnerOdooId: number | null,
): Promise<string | null> {
  if (!partnerOdooId) return null;
  const link = await db.odooLink.findUnique({
    where: {
      workspaceId_entityType_odooId: {
        workspaceId,
        entityType: "vendor",
        odooId: partnerOdooId,
      },
    },
  });
  if (link) return link.localId;
  const p = (
    await client.searchRead("res.partner", [["id", "=", partnerOdooId]], ["name", "email", "phone"], {
      limit: 1,
    })
  )[0];
  if (!p) return null;
  const vendor = await db.vendor.create({
    data: {
      workspaceId,
      name: typeof p.name === "string" && p.name ? p.name : "Vendor",
      email: p.email ? String(p.email) : null,
      phone: p.phone ? String(p.phone) : null,
    },
  });
  await db.odooLink.create({
    data: {
      workspaceId,
      entityType: "vendor",
      localId: vendor.id,
      odooModel: "res.partner",
      odooId: partnerOdooId,
      contentHash: "",
      origin: "INBOUND",
    },
  });
  return vendor.id;
}

const WITH_LINES = { lines: { orderBy: { position: "asc" as const } } };

export const purchaseOrderMapper: EntityMapper<PoLocal> = {
  entityType: "purchase_order",
  odooModel: "purchase.order",
  label: "Purchase orders",
  pull: true, // two-way: inbound handled by aywaApply below
  odooFields: [
    "id",
    "name",
    "origin",
    "partner_id",
    "state",
    "date_order",
    "amount_total",
    "write_date",
  ],

  async aywaGet(workspaceId, localId) {
    return db.purchaseOrder.findFirst({
      where: { id: localId, workspaceId },
      include: WITH_LINES,
    });
  },

  async aywaList(workspaceId) {
    return db.purchaseOrder.findMany({
      where: { workspaceId },
      include: WITH_LINES,
      orderBy: { updatedAt: "asc" },
      take: 500,
    });
  },

  async matchOdoo(client, local) {
    const hits = await client.searchRead(
      "purchase.order",
      [["origin", "=", local.number]],
      ["id"],
      { limit: 1 },
    );
    const id = hits[0]?.id;
    return typeof id === "number" ? id : null;
  },

  async buildOutbound(ctx, local) {
    const partnerId = await ctx.odooIdFor("vendor", local.vendorId);
    // purchase.order can't be created without a vendor — skip until resolvable.
    if (!partnerId && ctx.mode === "create") return null;

    const datePlanned = odooDateTime(local.expectedDate ?? local.orderDate);
    const lineCmds: unknown[] = [];
    for (const ln of local.lines) {
      const productId = await ctx.odooIdFor("product", ln.productId);
      if (!productId) continue; // purchase.order.line requires a product
      lineCmds.push([
        0,
        0,
        {
          product_id: productId,
          name: ln.description || "Line",
          product_qty: ln.quantity,
          price_unit: ln.unitCost,
          date_planned: datePlanned,
        },
      ]);
    }
    const orderLine = ctx.mode === "update" ? [[5, 0, 0], ...lineCmds] : lineCmds;

    const payload: Record<string, unknown> = {
      origin: local.number,
      state: STATE_BY_STATUS[local.status] ?? "draft",
      date_order: odooDateTime(local.orderDate),
      order_line: orderLine,
    };
    if (partnerId) payload.partner_id = partnerId;
    return payload;
  },

  // INBOUND: Odoo purchase.order -> aywa PurchaseOrder (+ lines). Self-managed.
  async aywaApply(ctx: SelfInboundCtx, rec) {
    const { workspaceId, client, odooId } = ctx;
    const header =
      rec ??
      (
        await client.searchRead(
          "purchase.order",
          [["id", "=", odooId]],
          purchaseOrderMapper.odooFields,
          { limit: 1 },
        )
      )[0];
    if (!header) return;

    // Vendor: partner_id -> aywa Vendor (created from the partner if not linked).
    const vendorId = await vendorLocalId(workspaceId, client, m2oId(header.partner_id));

    // Lines: purchase.order.line.product_id is a product.product; map it to the
    // product.template aywa syncs, via product_template_id (fallback: variant read).
    const odooLines = await client.searchRead(
      "purchase.order.line",
      [["order_id", "=", odooId]],
      ["product_id", "product_template_id", "name", "product_qty", "price_unit", "display_type"],
      { order: "sequence, id" },
    );
    const lines: {
      productId: string | null;
      description: string;
      quantity: number;
      unitCost: number;
      position: number;
    }[] = [];
    let pos = 0;
    for (const ln of odooLines) {
      if (ln.display_type) continue; // skip section / note lines
      let tmplId = m2oId(ln.product_template_id);
      if (!tmplId) {
        const variantId = m2oId(ln.product_id);
        if (variantId) {
          const v = (
            await client.searchRead("product.product", [["id", "=", variantId]], ["product_tmpl_id"], {
              limit: 1,
            })
          )[0];
          tmplId = v ? m2oId(v.product_tmpl_id) : null;
        }
      }
      const productId = await ctx.localIdForOdoo("product", tmplId);
      lines.push({
        productId,
        description: typeof ln.name === "string" && ln.name ? ln.name : "Line",
        quantity: Number(ln.product_qty) || 0,
        unitCost: Number(ln.price_unit) || 0,
        position: pos++,
      });
    }

    const status = STATUS_BY_STATE[String(header.state)] ?? "DRAFT";
    const orderDate = parseOdooDate(header.date_order);
    const amount = Number(header.amount_total) || 0;
    const origin =
      typeof header.origin === "string" && header.origin ? header.origin : null;

    const hash = hashPayload({ vendorId, status, amount, orderDate: orderDate?.toISOString() ?? null, lines });
    const link = await ctx.getLink();
    if (link && link.contentHash === hash) return;

    let localId = link?.localId ?? null;
    if (!localId && origin) {
      const match = await db.purchaseOrder.findFirst({
        where: { workspaceId, number: origin },
        select: { id: true },
      });
      localId = match?.id ?? null;
    }

    const headerData = {
      vendorId,
      status,
      amount,
      ...(orderDate ? { orderDate } : {}),
    };

    if (localId) {
      await db.purchaseOrder.update({ where: { id: localId }, data: headerData });
      await db.purchaseOrderLine.deleteMany({ where: { orderId: localId } });
      if (lines.length) {
        await db.purchaseOrderLine.createMany({
          data: lines.map((l) => ({ ...l, orderId: localId as string })),
        });
      }
    } else {
      const number = origin ?? (await nextPurchaseOrderNumber(workspaceId));
      const created = await db.purchaseOrder.create({
        data: { workspaceId, number, ...headerData, lines: { create: lines } },
      });
      localId = created.id;
    }

    await ctx.saveLink(localId, hash);
  },
};
