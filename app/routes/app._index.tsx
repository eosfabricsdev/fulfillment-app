// @ts-nocheck
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useRevalidator, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";

// Cache resolved cutter names by user id (the session token `sub`) so the online-
// token exchange below runs at most once per cutter per server instance, not on
// every 30s revalidation.
const cutterNameCache = new Map<string, string>();

// The raw App Bridge session token (id_token JWT). Present as the Bearer token on
// data/fetch requests and as the `id_token` query param on document requests.
function getRawSessionToken(request: Request): string | null {
  const authHeader = request.headers.get("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.slice("Bearer ".length);
  }
  try {
    const idToken = new URL(request.url).searchParams.get("id_token");
    if (idToken) return idToken;
  } catch {
    // ignore
  }
  return null;
}
import prisma from "../db.server";

const VIRTUAL_SKU = "85496775805861";

// Shopify caps order tags at 40 chars and SILENTLY rejects over-length tags (HTTP
// 200 + userErrors). The cut-line tag is "<prefix><14-digit line id>_<sku>", so the
// prefix length directly limits how much SKU fits. We use the short "picked:" prefix
// (vs the old "picked-line:") to leave ~18 chars for the SKU, still capping the whole
// tag at 40 so it always persists.
//
// Matching accepts BOTH "picked:" and the legacy "picked-line:" so orders cut before
// this change keep working. "picked:" is safe against the loader's `-tag:picked`
// filter: Shopify `tag:` is an exact match (proven — legacy "picked-line:" tags were
// never caught by `tag:picked`, or partial orders would have vanished).
const PICKED_LINE_PREFIX = "picked:";
const PICKED_LINE_PREFIXES = ["picked:", "picked-line:"];

function pickedLineTag(numericId: string, sku: string | null | undefined): string {
  const base = `${PICKED_LINE_PREFIX}${numericId}`;
  return sku ? `${base}_${sku}`.slice(0, 40) : base;
}

// True if `tag` is the picked-line tag for this numeric line id (new or legacy form).
function isPickedLineTagFor(tag: string, numericId: string): boolean {
  const lower = tag.toLowerCase();
  return PICKED_LINE_PREFIXES.some((prefix) => {
    const p = `${prefix}${numericId}`.toLowerCase();
    return lower === p || lower.startsWith(p + "_");
  });
}

// True if `tag` is any picked-line tag (new or legacy) — used to skip them.
function isAnyPickedLineTag(tag: string): boolean {
  const lower = tag.toLowerCase();
  return PICKED_LINE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

type Metafield = {
  key: string;
  value: string;
  namespace: string;
};

type Variant = {
  id: string;
  barcode: string | null;
  inventoryQuantity: number;
  image: {
    url: string;
    altText: string | null;
  } | null;
  binNumber: { value: string } | null;
  colorCode: { value: string } | null;
} | null;

type Product = {
  id: string;
  productType: string | null;
  featuredImage: {
    url: string;
    altText: string | null;
  } | null;
};

type LineItem = {
  id: string | null;
  title: string;
  quantity: number;
  currentQuantity: number;
  unfulfilledQuantity: number;
  fulfillmentStatus: string | null;
  sku: string | null;
  vendor: string | null;
  variantTitle: string | null;
  product: Product | null;
  variant: Variant | null;
};

type Customer = {
  id: string;
  displayName: string;
} | null;

type FulfillmentOrder = {
  id: string;
  fulfillmentHolds: Array<{
    reason: string;
  }>;
};

type RawOrder = {
  id: string;
  name: string;
  createdAt: string;
  note: string | null;
  tags: string[];
  displayFulfillmentStatus: string | null;
  customer: Customer;
  fulfillmentOrders: {
    nodes: FulfillmentOrder[];
  };
  lineItems: {
    edges: Array<{
      node: LineItem;
    }>;
  };
};

type CutListItem = {
  orderId: string;
  orderName: string;
  orderCreatedAt: string;
  orderNote: string | null;
  orderTags: string[];
  customerId: string | null;
  customerName: string;
  lineItemId: string;
  productId: string;
  productTitle: string;
  productType: string | null;
  sku: string;
  variantTitle: string | null;
  quantity: number;
  variantId: string;
  barcode: string | null;
  binNumber: string;
  fabricLength: string | null;
  colorCode: string | null;
  hasHold: boolean;
  displayFulfillmentStatus: string | null;
  allLineItems: LineItem[];
  productImage: string | null;
  productThumb: string | null;
  productImageAlt: string | null;
  // Available (sellable) inventory for this line's variant, net of what orders have
  // already committed. `<= 0` means cutting this brings the fabric to 0 or negative —
  // the "check inventory" warning. Null when the variant doesn't report inventory.
  inventoryQuantity: number | null;
};

function isPickedByTag(orderTags: string[]): boolean {
  return orderTags.some((tag) => {
    const normalized = tag.trim().toLowerCase();
    return normalized.includes("picked by");
  });
}

function toCutListItems(
  orders: RawOrder[],
  options?: {
    includePicked?: boolean;
  },
): CutListItem[] {
  const includePicked = options?.includePicked ?? false;
  const items: CutListItem[] = [];

  for (const order of orders) {
    if (isPickedByTag(order.tags ?? [])) continue;
    const hasHold = order.fulfillmentOrders.nodes.some(
      (fo) => fo.fulfillmentHolds.length > 0,
    );
    const allLineItems = order.lineItems.edges.map((e) => e.node);

    for (const edge of order.lineItems.edges) {
      const lineItem = edge.node;
      if (!includePicked) {
        if (lineItem.unfulfilledQuantity === 0) continue;
        if (lineItem.fulfillmentStatus?.toLowerCase() === "fulfilled") continue;
        if (lineItem.currentQuantity === 0) continue;
        if (isPickedByTag(order.tags ?? [])) continue;
      }
      
      if (lineItem.sku === VIRTUAL_SKU) continue;

      const binNumber = lineItem.variant?.binNumber?.value || "";
      const colorCode = lineItem.variant?.colorCode?.value || null;
      const fabricLength = null;

        if (!lineItem.title) continue;
        if (!lineItem.id) continue;

      items.push({
        orderId: order.id,
        orderName: order.name,
        orderCreatedAt: order.createdAt,
        orderNote: order.note,
        orderTags: order.tags ?? [],
        customerId: order.customer?.id || null,
        customerName: order.customer?.displayName || "Guest",
        lineItemId: lineItem.id || `${order.id}-${lineItem.title}`,
        productId: lineItem.product?.id || "",
        productTitle: lineItem.title,
        sku: lineItem.sku || "",
        variantTitle: lineItem.variantTitle,
        quantity: lineItem.currentQuantity,
        variantId: lineItem.variant?.id || "",
        barcode: lineItem.variant?.barcode || null,
        binNumber,
        hasHold,
        displayFulfillmentStatus: order.displayFulfillmentStatus ?? null,
        allLineItems,
        productImage:
          lineItem.variant?.image?.url ||
          lineItem.product?.featuredImage?.url ||
          null,
        // Small (≤300px) version for the 150px list thumbnail. The originals are ~2048px /
        // ~0.8 MB each, so a big list downloaded hundreds of MB; the 300px copy is ~35 KB.
        // The full-size `productImage` is still used for the click-to-enlarge preview.
        productThumb:
          lineItem.variant?.image?.thumbUrl ||
          lineItem.product?.featuredImage?.thumbUrl ||
          null,
        productImageAlt:
          lineItem.variant?.image?.altText ||
          lineItem.product?.featuredImage?.altText ||
          null,
        productType: lineItem.product?.productType || null,
        fabricLength,
        colorCode,
        inventoryQuantity: lineItem.variant?.inventoryQuantity ?? null,
      });
    }
  }

  return items;
}

// Calls admin.graphql with a few retries on TRANSIENT failures (Shopify 503 "Service
// Unavailable", 500s, network blips). Without this, one momentary Shopify hiccup
// white-screens the whole loader with a raw error. Retries are bounded with a short
// backoff; a genuinely persistent error still throws after the last attempt.
//
// THROTTLES are handled separately (2026-12-02, BFCM-volume slowness): when Shopify's
// rate-limit bucket is empty it rejects the query as THROTTLED (thrown by the library).
// The old 300/600ms retry was far too short for the bucket to refill, so a throttled page
// failed the WHOLE load, which then restarted from page 1. Now a throttle waits as long as
// Shopify's own throttleStatus says the bucket needs (capped), with its own attempt budget,
// so a big load pauses and resumes instead of failing.
const MAX_THROTTLE_WAITS = 8;
const MAX_THROTTLE_WAIT_MS = 10000;

function getThrottleWaitMs(err: any): number | null {
  const gqlErrors = err?.body?.errors?.graphQLErrors ?? [];
  const isThrottled =
    gqlErrors.some((e: any) => e?.extensions?.code === "THROTTLED") ||
    /throttled/i.test(String(err?.message ?? "")) ||
    err?.response?.code === 429 ||
    err?.response?.status === 429;
  if (!isThrottled) return null;

  const cost = err?.body?.extensions?.cost;
  const status = cost?.throttleStatus;
  if (status?.restoreRate && cost?.requestedQueryCost != null) {
    const deficit = cost.requestedQueryCost - (status.currentlyAvailable ?? 0);
    const ms = Math.ceil((Math.max(deficit, 0) / status.restoreRate) * 1000) + 250;
    return Math.min(Math.max(ms, 500), MAX_THROTTLE_WAIT_MS);
  }
  return 2000;
}

async function graphqlWithRetry(
  admin: any,
  query: string,
  options: any,
  maxAttempts = 3,
) {
  let lastErr: unknown;
  let attempt = 1;
  let throttleWaits = 0;
  while (attempt <= maxAttempts) {
    try {
      return await admin.graphql(query, options);
    } catch (err) {
      lastErr = err;
      const throttleMs = getThrottleWaitMs(err);
      if (throttleMs != null && throttleWaits < MAX_THROTTLE_WAITS) {
        throttleWaits++;
        console.warn(
          `[cutlist-load] throttled by Shopify, waiting ${throttleMs}ms (wait ${throttleWaits}/${MAX_THROTTLE_WAITS})`,
        );
        await new Promise((r) => setTimeout(r, throttleMs));
        continue; // a throttle wait doesn't use up a normal retry attempt
      }
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 300 * attempt)); // 300ms, 600ms
      }
      attempt++;
    }
  }
  throw lastErr;
}

// Line-item fields, shared by the orders page query and the overflow follow-up below.
const LINE_ITEM_FIELDS = `#graphql
  id
  title
  quantity
  currentQuantity
  unfulfilledQuantity
  fulfillmentStatus
  sku
  vendor
  variantTitle
  product {
    id
    productType
    featuredImage {
      url
      thumbUrl: url(transform: { maxWidth: 300, maxHeight: 300 })
      altText
    }
  }
  variant {
    id
    barcode
    inventoryQuantity
    image {
      url
      thumbUrl: url(transform: { maxWidth: 300, maxHeight: 300 })
      altText
    }
    binNumber: metafield(namespace: "custom", key: "bin_number") {
      value
    }
    colorCode: metafield(namespace: "custom", key: "color_code") {
      value
    }
  }
`;

// Shopify charges a query's REQUESTED cost up front, and nested connections are priced by
// their `first` size — so `lineItems(first: 50)` priced every order as if it had 50 lines,
// even though almost all have a handful. That inflated cost is what drains the rate-limit
// bucket on big loads. Pages now ask for LINE_ITEMS_PER_ORDER lines; the rare order with
// more gets the rest via fetchRemainingLineItems, so the data is identical.
const LINE_ITEMS_PER_ORDER = 15;

// Fetches the rest of an order's line items when it has more than LINE_ITEMS_PER_ORDER.
async function fetchRemainingLineItems(
  admin: any,
  orderId: string,
  after: string,
) {
  const extra: any[] = [];
  let cursor: string | null = after;
  for (let page = 0; page < 20 && cursor; page++) {
    const response = await graphqlWithRetry(
      admin,
      `#graphql
    query GetOrderLineItems($id: ID!, $after: String) {
      order(id: $id) {
        lineItems(first: 50, after: $after) {
          edges {
            node {
              ${LINE_ITEM_FIELDS}
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }`,
      { variables: { id: orderId, after: cursor } },
    );
    const json = await response.json();
    const conn = json.data?.order?.lineItems;
    if (!conn) break;
    extra.push(...(conn.edges ?? []));
    cursor = conn.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
  }
  return extra;
}

// Fetches ALL orders matching `query` via cursor pagination. Each page is a small,
// fixed-cost GraphQL request, so the loader never trips Shopify's single-query cost
// ceiling (1000 points) no matter how many orders match — and it no longer silently
// caps at 250. Pages are stitched into one edges[] array, so callers are unchanged.
//
// Pacing (2026-12-02): after each page we read Shopify's throttleStatus and, if the
// bucket can't afford another page, wait just long enough for it to refill — so big
// loads slow down a little instead of hitting THROTTLED errors. Logs one
// `[cutlist-load]` line per query (pages, orders, time, cost) for diagnosing load time.
async function queryOrders(admin: any, query: string, label = "orders") {
  const PAGE_SIZE = 50;
  const MAX_PAGES = 60; // safety stop (~3000 orders) so a bad cursor can't loop forever
  const allEdges: any[] = [];
  let after: string | null = null;
  const startedAt = Date.now();
  let pages = 0;
  let pacedMs = 0;
  let overflowOrders = 0;
  let lastRequestedCost: number | null = null;
  let lastActualCost: number | null = null;
  let minAvailable: number | null = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const response = await graphqlWithRetry(
      admin,
      `#graphql
    query GetOrders($first: Int!, $query: String!, $after: String, $lineItemsFirst: Int!) {
      orders(first: $first, query: $query, after: $after) {
        edges {
          node {
            id
            name
            tags
            createdAt
            note
            displayFulfillmentStatus
            customer {
              id
              displayName
            }
            fulfillmentOrders(first: 3) {
              nodes {
                id
                fulfillmentHolds {
                  reason
                }
              }
            }
            lineItems(first: $lineItemsFirst) {
              edges {
                node {
                  ${LINE_ITEM_FIELDS}
                }
              }
              pageInfo {
                hasNextPage
                endCursor
              }
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }`,
      {
        variables: {
          first: PAGE_SIZE,
          query,
          after,
          lineItemsFirst: LINE_ITEMS_PER_ORDER,
        },
      },
    );

    const json = await response.json();
    pages++;
    const orders = json.data?.orders;
    if (!orders) {
      console.warn(`[cutlist-load] ${label}: page ${pages} returned no orders data — stopping`);
      break;
    }

    const edges = orders.edges ?? [];
    // Rare: an order with more lines than LINE_ITEMS_PER_ORDER — fetch the rest so the
    // order is complete before it reaches the cut list.
    for (const edge of edges) {
      const li = edge?.node?.lineItems;
      if (li?.pageInfo?.hasNextPage && li.pageInfo.endCursor) {
        overflowOrders++;
        const extra = await fetchRemainingLineItems(
          admin,
          edge.node.id,
          li.pageInfo.endCursor,
        );
        li.edges = [...(li.edges ?? []), ...extra];
      }
    }
    allEdges.push(...edges);

    const cost = json.extensions?.cost;
    if (cost) {
      lastRequestedCost = cost.requestedQueryCost ?? lastRequestedCost;
      lastActualCost = cost.actualQueryCost ?? lastActualCost;
    }

    if (!orders.pageInfo?.hasNextPage) break;
    after = orders.pageInfo.endCursor;

    // Pace: if the bucket can't cover another page of this size, wait for it to refill.
    const status = cost?.throttleStatus;
    if (status?.restoreRate && cost?.requestedQueryCost != null) {
      const available = status.currentlyAvailable ?? 0;
      minAvailable = minAvailable == null ? available : Math.min(minAvailable, available);
      const deficit = cost.requestedQueryCost - available;
      if (deficit > 0) {
        const waitMs = Math.min(
          Math.ceil((deficit / status.restoreRate) * 1000) + 100,
          MAX_THROTTLE_WAIT_MS,
        );
        pacedMs += waitMs;
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }

  console.log(
    `[cutlist-load] ${label}: ${allEdges.length} orders, ${pages} pages, ${Date.now() - startedAt}ms ` +
      `(paced ${pacedMs}ms, overflow orders ${overflowOrders}, cost/page requested ${lastRequestedCost} ` +
      `actual ${lastActualCost}, min bucket available ${minAvailable})`,
  );

  return { edges: allEdges };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session, sessionToken } = await authenticate.admin(request);
  const loadStartedAt = Date.now();

  // The two order queries are independent, so run them at the same time instead of
  // one after the other (both share Shopify's rate-limit bucket; pacing above keeps
  // them from over-drawing it).
  const [mainOrdersResult, pickedTodayResult] = await Promise.all([
    queryOrders(
      admin,
      `(fulfillment_status:unfulfilled OR fulfillment_status:on_hold OR fulfillment_status:partial) -status:cancelled -tag:picked -tag:'picked by EasyScan'`,
      "main",
    ),
    queryOrders(
      admin,
      `(tag:picked OR tag:'partially picked') -fulfillment_status:fulfilled`,
      "pickedToday",
    ),
  ]);
  console.log(`[cutlist-load] total order fetch ${Date.now() - loadStartedAt}ms`);


  const rawOrders: RawOrder[] = mainOrdersResult.edges.map((e: any) => e.node);
  const pickedOrders: RawOrder[] = pickedTodayResult.edges.map(
    (e: any) => e.node,
  );

  const cutListItems = toCutListItems(rawOrders, { includePicked: false });
  const pickedTodayItems = toCutListItems(pickedOrders, { includePicked: true });

  // Resolve the acting cutter's name for Cut History attribution. The app's
  // primary auth is OFFLINE (app-level) tokens, which have no user identity, so
  // `currentStaffMember` returns null and everything logged "Unknown". Instead,
  // do a SCOPED, read-only ONLINE-token exchange here only: the App Bridge
  // session token identifies the user (`sub`), and exchanging it for an online
  // token yields `associated_user` (their name). This does NOT change the app's
  // auth model — the online session is never stored, and any failure falls back
  // to "Unknown" (identical to prior behavior). Cached per user id so it runs at
  // most once per cutter per server instance (not on every 30s revalidation).
  let staffMember: { id: string; name: string; email: string | null } | null =
    null;
  try {
    const userId = sessionToken?.sub ? String(sessionToken.sub) : null;
    const rawToken = getRawSessionToken(request);
    if (userId) {
      const cachedName = cutterNameCache.get(userId);
      if (cachedName) {
        staffMember = { id: userId, name: cachedName, email: null };
      } else if (rawToken) {
        // Direct token-exchange call (the library's internal `api` object isn't
        // exposed on the public shopifyApp return, so we build the request the
        // same way it does). Exchanges the App Bridge session token for an ONLINE
        // access token purely to read `associated_user` (the cutter's name). The
        // online token is discarded — the app's offline auth is untouched.
        const exchangeResp = await fetch(
          `https://${session.shop}/admin/oauth/access_token`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              client_id: process.env.SHOPIFY_API_KEY,
              client_secret: process.env.SHOPIFY_API_SECRET,
              grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
              subject_token: rawToken,
              subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
              requested_token_type:
                "urn:shopify:params:oauth:token-type:online-access-token",
            }),
          },
        );
        if (exchangeResp.ok) {
          const json = await exchangeResp.json();
          const au = json?.associated_user;
          const fullName = [au?.first_name, au?.last_name]
            .filter(Boolean)
            .join(" ")
            .trim();
          if (fullName) {
            cutterNameCache.set(userId, fullName);
            staffMember = {
              id: userId,
              name: fullName,
              email: au?.email ?? null,
            };
          }
        }
      }
    }
  } catch {
    // ignore — fall back to "Unknown" (unchanged behavior)
  }

  // Most recent cut for THIS cutter, read from the persistent CutEvent log. Powers the
  // "Reprint last cut" strip so an item whose print froze is one click to re-print — and
  // because it comes from the DB (not client state), it survives a browser close/crash.
  let lastCut: {
    orderName: string | null;
    lineItemId: string;
    sku: string | null;
  } | null = null;
  try {
    const evt = await prisma.cutEvent.findFirst({
      where: {
        shop: session.shop,
        ...(staffMember?.name ? { cutterName: staffMember.name } : {}),
      },
      orderBy: { createdAt: "desc" },
      select: { orderName: true, lineItemId: true, sku: true },
    });
    if (evt) lastCut = evt;
  } catch {
    // ignore — strip just won't show
  }

  return {
    cutListItems,
    pickedTodayItems,
    shop: session.shop,
    staffMember,
    employeeName: staffMember?.name || "Unknown",
    lastCut,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();

  const intent = String(formData.get("intent") || "");

  if (intent === "logCut") {
    const eventsJson = String(formData.get("events") || "[]");
    try {
      const events = JSON.parse(eventsJson) as Array<{
        cutterId?: string | null;
        cutterName: string;
        orderId: string;
        orderName?: string | null;
        lineItemId: string;
        sku?: string | null;
      }>;
      if (Array.isArray(events) && events.length > 0) {
        await prisma.cutEvent.createMany({
          data: events.map((e) => ({
            shop: session.shop,
            cutterId: e.cutterId ?? null,
            cutterName: e.cutterName,
            orderId: e.orderId,
            orderName: e.orderName ?? null,
            lineItemId: e.lineItemId,
            sku: e.sku ?? null,
          })),
        });
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  const orderId = String(formData.get("orderId") || "");
  const tags = formData.getAll("tags").map(String);

  if (!intent || !orderId) {
    return { ok: false };
  }

  if (intent === "tagsAdd") {
    await admin.graphql(
      `#graphql
      mutation TagsAdd($id: ID!, $tags: [String!]!) {
        tagsAdd(id: $id, tags: $tags) {
          node { id }
          userErrors { field message }
        }
      }`,
      {
        variables: { id: orderId, tags },
      },
    );
    return { ok: true };
  }

  if (intent === "tagsRemove") {
    await admin.graphql(
      `#graphql
      mutation TagsRemove($id: ID!, $tags: [String!]!) {
        tagsRemove(id: $id, tags: $tags) {
          node { id }
          userErrors { field message }
        }
      }`,
      {
        variables: { id: orderId, tags },
      },
    );
    return { ok: true };
  }

  if (intent === "tagsUpdate") {
    const removeTags = formData.getAll("removeTags").map(String);
    const addTags = formData.getAll("addTags").map(String);
    if (removeTags.length > 0) {
      await admin.graphql(
        `#graphql
        mutation TagsRemove($id: ID!, $tags: [String!]!) {
          tagsRemove(id: $id, tags: $tags) {
            node { id }
            userErrors { field message }
          }
        }`,
        { variables: { id: orderId, tags: removeTags } },
      );
    }
    if (addTags.length > 0) {
      await admin.graphql(
        `#graphql
        mutation TagsAdd($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) {
            node { id }
            userErrors { field message }
          }
        }`,
        { variables: { id: orderId, tags: addTags } },
      );
    }
    return { ok: true };
  }

  return { ok: false };
};

export default function CutListPage() {
  const data = useLoaderData<typeof loader>();
  // All order-tag writes go to the /api/order-tags resource route via fetch, queued
  // PER ORDER. Shopify tag mutations are read-modify-write, so two writes to the same
  // order running at once clobber each other (lost updates) — cutting several items of
  // one order in quick succession would drop tags (picked-line / picked / partially
  // picked). Chaining per order serializes same-order writes (no race) while different
  // orders still run in parallel. (A shared useFetcher cancels in-flight submits; a raw
  // fetch to /app 405s under single fetch — hence a dedicated resource route we await.)
  const orderWriteQueues = useRef<Map<string, Promise<unknown>>>(new Map());
  const enqueueWrite = (form: FormData) => {
    const intent = String(form.get("intent") || "");
    const key =
      intent === "logCut"
        ? "__logcut__"
        : String(form.get("orderId") || "__none__");
    const prev = orderWriteQueues.current.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() =>
        fetch(`/api/order-tags${window.location.search}`, {
          method: "POST",
          body: form,
        }),
      )
      .then(async (resp) => {
        if (!resp.ok) {
          const body = await resp.json().catch(() => null);
          console.error("[order-tags] write rejected", resp.status, body);
        }
      })
      .catch((err) => console.error("[order-tags] write error", err));
    orderWriteQueues.current.set(key, next);
    return next;
  };
  const staffMember = data.staffMember;

  // Client-side "most recent cut" time per order, updated on EVERY cut (the tag timestamps
  // only capture an order's first + final cut, so they can't reliably surface an order
  // that a cutter came back to). Drives the Cut Log sort; resets on reload, where the tag
  // timestamp is the fallback. Keyed by orderId.
  const [orderLastCutAt, setOrderLastCutAt] = useState<Record<string, number>>(
    {},
  );

  const submitLogCut = (
    events: Array<{
      orderId: string;
      orderName: string;
      lineItemId: string;
      sku: string | null;
    }>,
  ) => {
    if (events.length === 0) return;
    // Stamp each order's most-recent-cut time so the Cut Log can float it to the top.
    const cutAt = Date.now();
    setOrderLastCutAt((prev) => {
      const next = { ...prev };
      for (const e of events) next[e.orderId] = cutAt;
      return next;
    });
    const form = new FormData();
    form.append("intent", "logCut");
    form.append(
      "events",
      JSON.stringify(
        events.map((e) => ({
          cutterId: staffMember?.id ?? null,
          cutterName: staffMember?.name || "Unknown",
          orderId: e.orderId,
          orderName: e.orderName,
          lineItemId: e.lineItemId,
          sku: e.sku ?? null,
        })),
      ),
    );
    enqueueWrite(form);
  };
  const revalidator = useRevalidator();

  const [cutListItems, setCutListItems] = useState<CutListItem[]>(
    data.cutListItems || [],
  );
  useEffect(() => {
    const newCutListItems = data.cutListItems || [];
    const newPickedTodayItems = data.pickedTodayItems || [];

    const protectedOrderIds = getProtectedOrderIds();

    setCutListItems((prev) => {
      if (protectedOrderIds.size === 0) return newCutListItems;
      const prevByLineId = new Map(prev.map((i) => [i.lineItemId, i]));
      const prevByOrderId = new Map<string, CutListItem[]>();
      for (const i of prev) {
        if (!prevByOrderId.has(i.orderId)) prevByOrderId.set(i.orderId, []);
        prevByOrderId.get(i.orderId)!.push(i);
      }
      const seenOrderIds = new Set<string>();
      const merged: CutListItem[] = [];
      for (const item of newCutListItems) {
        seenOrderIds.add(item.orderId);
        if (protectedOrderIds.has(item.orderId)) {
          const local = prevByLineId.get(item.lineItemId);
          merged.push(local ?? item);
        } else {
          merged.push(item);
        }
      }
      for (const orderId of protectedOrderIds) {
        if (!seenOrderIds.has(orderId)) {
          const localItems = prevByOrderId.get(orderId) ?? [];
          merged.push(...localItems);
        }
      }
      return merged;
    });

    setPickedTodayItems((prev) => {
      if (protectedOrderIds.size === 0) return newPickedTodayItems;
      const prevByLineId = new Map(prev.map((i) => [i.lineItemId, i]));
      const prevByOrderId = new Map<string, CutListItem[]>();
      for (const i of prev) {
        if (!prevByOrderId.has(i.orderId)) prevByOrderId.set(i.orderId, []);
        prevByOrderId.get(i.orderId)!.push(i);
      }
      const seenOrderIds = new Set<string>();
      const merged: CutListItem[] = [];
      for (const item of newPickedTodayItems) {
        seenOrderIds.add(item.orderId);
        if (protectedOrderIds.has(item.orderId)) {
          const local = prevByLineId.get(item.lineItemId);
          merged.push(local ?? item);
        } else {
          merged.push(item);
        }
      }
      for (const orderId of protectedOrderIds) {
        if (!seenOrderIds.has(orderId)) {
          const localItems = prevByOrderId.get(orderId) ?? [];
          merged.push(...localItems);
        }
      }
      return merged;
    });

    setLastUpdated(new Date());

    const knownIds = new Set<string>();
    const persistedPicked = new Set<string>();
    for (const item of [...newCutListItems, ...newPickedTodayItems]) {
      knownIds.add(item.lineItemId);
      const numericId = item.lineItemId.split("/").pop();
      if (!numericId) continue;
      if (item.orderTags.some((t) => isPickedLineTagFor(t, numericId))) {
        persistedPicked.add(item.lineItemId);
      }
    }
    const lineItemToOrderId = new Map<string, string>();
    for (const item of [...newCutListItems, ...newPickedTodayItems]) {
      lineItemToOrderId.set(item.lineItemId, item.orderId);
    }

    setPickedItems((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (!knownIds.has(id)) {
          next.add(id);
          continue;
        }
        const oid = lineItemToOrderId.get(id);
        if (oid && protectedOrderIds.has(oid)) {
          next.add(id);
        }
      }
      persistedPicked.forEach((id) => next.add(id));
      return next;
    });

    const persistedPrinted = new Set<string>();
    for (const item of [...newCutListItems, ...newPickedTodayItems]) {
      if (!persistedPicked.has(item.lineItemId)) continue;
      if (item.orderTags.some((t) => t.toLowerCase() === "printed")) {
        persistedPrinted.add(item.lineItemId);
      }
    }
    setPrintedLines((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (!knownIds.has(id)) {
          next.add(id);
          continue;
        }
        const oid = lineItemToOrderId.get(id);
        if (oid && protectedOrderIds.has(oid)) {
          next.add(id);
        }
      }
      persistedPrinted.forEach((id) => next.add(id));
      return next;
    });

    const persistedSkipped = new Set<string>();
    for (const item of newCutListItems) {
      const numericId = item.lineItemId.split("/").pop();
      if (!numericId) continue;
      const tag = `skipped:${numericId}`.toLowerCase();
      if (item.orderTags.some((t) => t.toLowerCase() === tag)) {
        persistedSkipped.add(item.lineItemId);
      }
    }
    setSkippedItems((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (!knownIds.has(id)) {
          next.add(id);
          continue;
        }
        const oid = lineItemToOrderId.get(id);
        if (oid && protectedOrderIds.has(oid)) {
          next.add(id);
        }
      }
      persistedSkipped.forEach((id) => next.add(id));
      return next;
    });
  }, [data.cutListItems, data.pickedTodayItems]);

  // Build a real Shopify admin URL for a resource so its link can open in a NEW browser
  // tab (target="_blank"). We can't reuse the `shopify://admin/...` App Bridge deep links
  // for this — those drive the parent admin (stealing the cutter's place), and the
  // shopify:// scheme won't resolve in a fresh tab. The full admin URL does.
  const storeHandle = (data.shop || "").replace(".myshopify.com", "");
  const adminUrl = (resource: "products" | "orders" | "customers", id: string) =>
    `https://admin.shopify.com/store/${storeHandle}/${resource}/${id}`;

  const [loading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [pickedItems, setPickedItems] = useState<Set<string>>(new Set());
  const [printedLines, setPrintedLines] = useState<Set<string>>(new Set());
  const [skippedItems, setSkippedItems] = useState<Set<string>>(new Set());

  const recentMutationsRef = useRef<Map<string, number>>(new Map());
  const markOrderMutated = (orderId: string) => {
    recentMutationsRef.current.set(orderId, Date.now());
  };
  const getProtectedOrderIds = (): Set<string> => {
    const now = Date.now();
    const protectedIds = new Set<string>();
    for (const [orderId, ts] of recentMutationsRef.current) {
      if (now - ts < 60000) protectedIds.add(orderId);
      else recentMutationsRef.current.delete(orderId);
    }
    return protectedIds;
  };

  type RushAlert = {
    orderId: string;
    orderName: string;
    itemCount: number;
    skus: string[];
  };
  const [newRushAlerts, setNewRushAlerts] = useState<RushAlert[]>([]);
  const seenRushOrderIdsRef = useRef<Set<string> | null>(null);

  type ActionEntry = {
    id: string;
    type: "skip" | "unskip" | "print" | "printBundle";
    description: string;
    lineItemIds: string[];
    orderId: string;
    includeBin?: boolean;
  };
  const [undoStack, setUndoStack] = useState<ActionEntry[]>([]);
  const [redoStack, setRedoStack] = useState<ActionEntry[]>([]);

  const pushAction = (entry: ActionEntry) => {
    setUndoStack((prev) => [...prev.slice(-19), entry]);
    setRedoStack([]);
  };

  const findItemById = (lineItemId: string): CutListItem | undefined => {
    return (
      cutListItems.find((i) => i.lineItemId === lineItemId) ??
      pickedTodayItems.find((i) => i.lineItemId === lineItemId)
    );
  };

  const undoLastAction = () => {
    if (undoStack.length === 0) return;
    const action = undoStack[undoStack.length - 1];
    const items = action.lineItemIds
      .map((id) => findItemById(id))
      .filter((i): i is CutListItem => !!i);

    if (items.length === 0) {
      setUndoStack((prev) => prev.slice(0, -1));
      return;
    }

    switch (action.type) {
      case "skip":
        unskipItem(items[0], { fromHistory: true });
        break;
      case "unskip":
        skipItem(items[0], { fromHistory: true });
        break;
      case "print":
      case "printBundle":
        moveItemsToCutList(items);
        break;
    }

    setUndoStack((prev) => prev.slice(0, -1));
    setRedoStack((prev) => [...prev, action]);
  };

  const redoLastAction = () => {
    if (redoStack.length === 0) return;
    const action = redoStack[redoStack.length - 1];
    const items = action.lineItemIds
      .map((id) => findItemById(id))
      .filter((i): i is CutListItem => !!i);

    if (items.length === 0) {
      setRedoStack((prev) => prev.slice(0, -1));
      return;
    }

    switch (action.type) {
      case "skip":
        skipItem(items[0], { fromHistory: true });
        break;
      case "unskip":
        unskipItem(items[0], { fromHistory: true });
        break;
      case "print":
        openPrint(items[0], action.includeBin ?? true, {
          skipWindow: true,
          fromHistory: true,
        });
        break;
      case "printBundle":
        printSwatchBundle(items, { fromHistory: true });
        break;
    }

    setRedoStack((prev) => prev.slice(0, -1));
    setUndoStack((prev) => [...prev, action]);
  };
  const [readyToPrint, setReadyToPrint] = useState<Set<string>>(new Set());
  const [employeeName] = useState<string>(data.employeeName || "Unknown");
  const [lastUpdated, setLastUpdated] = useState<Date>(new Date());
  const [secondsSinceUpdate, setSecondsSinceUpdate] = useState<number>(0);
  const [currentFilter, setCurrentFilter] = useState<
    | "all"
    | "rush"
    | "rollEnds"
    | "swatches"
    | "totalSwatches"
    | "pickedToday"
    | "multiple"
    | "hold"
    | "readyToShip"
    | "localPickup"
  >("all");
  const [pickedTodayItems, setPickedTodayItems] = useState<CutListItem[]>(
    data.pickedTodayItems || [],
  );
  const [activeLineId, setActiveLineId] = useState<string | null>(null);
  const [showProductCountModal, setShowProductCountModal] =
    useState<boolean>(false);
  const [productCountModalItems, setProductCountModalItems] = useState<
    LineItem[]
  >([]);
  const [productCountModalOrderName, setProductCountModalOrderName] =
    useState<string>("");
  const [previewImage, setPreviewImage] = useState<{
    url: string;
    alt: string;
  } | null>(null);
  const [barcodeInputs, setBarcodeInputs] = useState<Record<string, string>>({});
  const [barcodeErrors, setBarcodeErrors] = useState<Record<string, string>>({});

  const rushOrders = useMemo(
    () =>
      cutListItems.filter(
        (item) =>
          isRushOrder(item.orderTags) &&
          !hasReadyToShipTag(item) &&
          !pickedItems.has(item.lineItemId),
      ),
    [cutListItems, pickedItems],
  );

  // Held line items, gathered from BOTH the cut list and the picked-today set. A
  // fulfillment hold can sit on an order in any cut state: still-being-cut orders come
  // from cutListItems, but a FULLY-cut held order is tagged `picked` (so the main query
  // excludes it) and only appears in pickedTodayItems. A held order can't ship, so it
  // must stay visible here even when fully cut — hence both sources (deduped by line).
  const holdItems = useMemo(() => {
    const seen = new Map<string, CutListItem>();
    for (const item of cutListItems) {
      if (item.hasHold) seen.set(item.lineItemId, item);
    }
    for (const item of pickedTodayItems) {
      if (item.hasHold && !seen.has(item.lineItemId)) {
        seen.set(item.lineItemId, item);
      }
    }
    return Array.from(seen.values());
  }, [cutListItems, pickedTodayItems]);

  const remainingByOrder = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of cutListItems) {
      if (item.sku === VIRTUAL_SKU) continue;
      if (pickedItems.has(item.lineItemId)) continue;
      counts.set(item.orderId, (counts.get(item.orderId) || 0) + 1);
    }
    return counts;
  }, [cutListItems, pickedItems]);

  const [completionMessage, setCompletionMessage] = useState<string | null>(null);
  // On a FINAL cut we show the "Order Complete" modal and DEFER the auto-advance to the
  // next line until the cutter acknowledges it — otherwise the next line's note pops
  // before/under the completion message (confusing). Holds the line to move to.
  const [pendingAdvance, setPendingAdvance] = useState<{
    lineItemId: string;
    markReadyToPrint: boolean;
  } | null>(null);
  // Activation alert modal. Carries the order note and/or the inventory warning — either
  // or both sections render depending on what applies to the activated line. Inventory
  // detection is fully independent of the note (see hasInventoryWarning); this is only the
  // shared presentation layer.
  const [noteModalContent, setNoteModalContent] = useState<{
    orderName: string;
    note: string | null;
    inventoryWarning: boolean;
  } | null>(null);
  const [readyToShipModalOrderId, setReadyToShipModalOrderId] = useState<
    string | null
  >(null);
  const [readyToShipSelections, setReadyToShipSelections] = useState<Set<string>>(
    new Set(),
  );
  const scanInputRef = useRef<any>(null);
  const completionModalRef = useRef<any>(null);

  // ── In-app "Command-F" list search ──────────────────────────────────────
  // Additive overlay ONLY: highlights matching text in the currently-rendered
  // list via the CSS Custom Highlight API (CSS.highlights). This does NOT mutate
  // the DOM, so React's 30s auto-refresh re-render can't clobber it and it can't
  // fight the cut/tag/print flow, sort, or filters. Scope = the <s-table> subtree
  // only (list rows), not the summary cards. Re-runs on data refresh via a
  // MutationObserver so counts/highlights stay live.
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [searchMatchCount, setSearchMatchCount] = useState<number>(0);
  const [searchCurrentMatch, setSearchCurrentMatch] = useState<number>(0); // 1-based; 0 = none
  const searchQueryRef = useRef<string>("");
  const searchCurrentRef = useRef<number>(0);
  const searchRangesRef = useRef<Range[]>([]);
  const searchContainerRef = useRef<any>(null);
  const stickyHeaderRef = useRef<any>(null);

  // Collapsible header sections so small screens (phones / the Shopify mobile
  // app) can see the list. Two independent toggles: the filter-card grid, and the
  // search + last-cut row. Display-only: hidden content stays mounted, so counts,
  // search, undo and reprint keep working. Remembered per device; both default to
  // shown so desktop stations are unchanged.
  const [filtersCollapsed, setFiltersCollapsed] = useState<boolean>(false);
  const [searchRowCollapsed, setSearchRowCollapsed] = useState<boolean>(false);
  useEffect(() => {
    try {
      if (window.localStorage.getItem("cutlistFiltersCollapsed") === "1") {
        setFiltersCollapsed(true);
      }
      if (window.localStorage.getItem("cutlistSearchRowCollapsed") === "1") {
        setSearchRowCollapsed(true);
      }
    } catch {}
  }, []);
  const makeCollapseToggle =
    (setter: (fn: (prev: boolean) => boolean) => void, key: string) => () =>
      setter((prev) => {
        const next = !prev;
        try {
          window.localStorage.setItem(key, next ? "1" : "0");
        } catch {}
        return next;
      });
  const toggleFiltersCollapsed = makeCollapseToggle(
    setFiltersCollapsed,
    "cutlistFiltersCollapsed",
  );
  const toggleSearchRowCollapsed = makeCollapseToggle(
    setSearchRowCollapsed,
    "cutlistSearchRowCollapsed",
  );
  const FILTER_LABELS: Record<string, string> = {
    all: "All",
    rush: "Rush Orders",
    rollEnds: "Roll Ends Only",
    swatches: "Swatches Only",
    totalSwatches: "Total Swatches to Pick",
    multiple: "Customers with Multiple Orders",
    localPickup: "Local Pickup",
    hold: "Fulfillment Hold",
    readyToShip: "Ready to Ship",
    pickedToday: "Cut Log",
  };
  const SEARCH_HL = "cutlist-search";
  const SEARCH_HL_CURRENT = "cutlist-search-current";

  // Register the highlight colors once (::highlight() pseudo-elements).
  useEffect(() => {
    const style = document.createElement("style");
    style.textContent = `
      ::highlight(${SEARCH_HL}) { background-color: #ffe08a; color: inherit; }
      ::highlight(${SEARCH_HL_CURRENT}) { background-color: #ff9d00; color: #111; }
    `;
    document.head.appendChild(style);
    return () => {
      try {
        document.head.removeChild(style);
      } catch {
        // ignore
      }
    };
  }, []);

  const applySearchHighlights = useCallback(() => {
    // @ts-ignore - CSS Custom Highlight API
    if (typeof CSS === "undefined" || !CSS.highlights) return;
    const ranges = searchRangesRef.current;
    // @ts-ignore
    CSS.highlights.delete(SEARCH_HL);
    // @ts-ignore
    CSS.highlights.delete(SEARCH_HL_CURRENT);
    if (!ranges.length) return;
    // @ts-ignore - Highlight is a global provided by the API
    CSS.highlights.set(SEARCH_HL, new Highlight(...ranges));
    const cur = searchCurrentRef.current;
    if (cur >= 1 && ranges[cur - 1]) {
      // @ts-ignore
      const curHl = new Highlight(ranges[cur - 1]);
      curHl.priority = 1; // paint the active match on top of the general set
      // @ts-ignore
      CSS.highlights.set(SEARCH_HL_CURRENT, curHl);
    }
  }, []);

  const recomputeSearch = useCallback(() => {
    const query = searchQueryRef.current.trim().toLowerCase();
    const container = searchContainerRef.current;
    const ranges: Range[] = [];
    if (query && container && typeof Range !== "undefined") {
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = (node.nodeValue || "").toLowerCase();
        if (!text) continue;
        let idx = text.indexOf(query);
        while (idx !== -1) {
          try {
            const range = new Range();
            range.setStart(node, idx);
            range.setEnd(node, idx + query.length);
            ranges.push(range);
          } catch {
            // ignore malformed ranges
          }
          idx = text.indexOf(query, idx + query.length);
        }
      }
    }
    searchRangesRef.current = ranges;
    let cur = searchCurrentRef.current;
    if (ranges.length === 0) cur = 0;
    else if (cur < 1) cur = 1;
    else if (cur > ranges.length) cur = ranges.length;
    searchCurrentRef.current = cur;
    setSearchMatchCount(ranges.length);
    setSearchCurrentMatch(cur);
    applySearchHighlights();
  }, [applySearchHighlights]);

  const scrollToCurrentMatch = useCallback(() => {
    const ranges = searchRangesRef.current;
    const cur = searchCurrentRef.current;
    const range = ranges[cur - 1];
    if (!range) return;
    // Polaris <s-text>/<s-table-cell>/<s-table-row> are all `display: contents`
    // (no layout box), so element.scrollIntoView on them is a no-op OR resolves
    // to a giant ancestor (the whole table). Instead read the *Range's* own
    // rectangle — that's the true rendered position of the matched text — and
    // scroll the real scroll container by the exact delta to center it.
    let rect: DOMRect | null = null;
    try {
      rect = range.getBoundingClientRect();
    } catch {
      rect = null;
    }
    if (!rect || (rect.width === 0 && rect.height === 0)) return;

    // Find the nearest scrollable ancestor; null => the page/window scrolls.
    let scroller: any = range.startContainer?.parentElement ?? null;
    while (
      scroller &&
      scroller !== document.body &&
      scroller !== document.documentElement
    ) {
      const style = window.getComputedStyle(scroller);
      const oy = style.overflowY;
      if (
        (oy === "auto" || oy === "scroll" || oy === "overlay") &&
        scroller.scrollHeight > scroller.clientHeight + 1
      ) {
        break;
      }
      scroller = scroller.parentElement;
    }
    const isWindowScroller =
      !scroller ||
      scroller === document.body ||
      scroller === document.documentElement;

    // Usable viewport. For the window, the sticky header overlays the top, so
    // treat the header's bottom edge as the top boundary (a centered match could
    // otherwise slip under it). For an element scroller, use its own box.
    const margin = 16;
    let viewTop: number;
    let viewBottom: number;
    if (isWindowScroller) {
      // Clamped at 0: on phones the header is NOT sticky (see .cutlist-sticky-header)
      // and can scroll off the top, leaving a negative bottom edge.
      viewTop = Math.max(
        0,
        stickyHeaderRef.current?.getBoundingClientRect?.().bottom ?? 0,
      );
      viewBottom = window.innerHeight || document.documentElement.clientHeight;
    } else {
      const sRect = scroller.getBoundingClientRect();
      viewTop = sRect.top;
      viewBottom = sRect.bottom;
    }

    // Already fully visible → do nothing (real Cmd-F leaves the page put).
    if (rect.top >= viewTop + margin && rect.bottom <= viewBottom - margin) {
      return;
    }

    // Off-screen → nudge just enough to bring it into view (no re-centering).
    let delta = 0;
    if (rect.top < viewTop + margin) {
      delta = rect.top - (viewTop + margin);
    } else {
      delta = rect.bottom - (viewBottom - margin);
    }
    if (isWindowScroller) {
      window.scrollBy({ top: delta, behavior: "smooth" });
    } else {
      scroller.scrollBy({ top: delta, behavior: "smooth" });
    }
  }, []);

  const stepSearchMatch = useCallback(
    (delta: number) => {
      const ranges = searchRangesRef.current;
      if (!ranges.length) return;
      let cur = searchCurrentRef.current || 1;
      cur = ((cur - 1 + delta + ranges.length) % ranges.length) + 1;
      searchCurrentRef.current = cur;
      setSearchCurrentMatch(cur);
      applySearchHighlights();
      scrollToCurrentMatch();
    },
    [applySearchHighlights, scrollToCurrentMatch],
  );

  // Recompute when the query changes; on a new query, jump to the first match.
  useEffect(() => {
    searchQueryRef.current = searchQuery;
    searchCurrentRef.current = searchQuery ? 1 : 0;
    recomputeSearch();
    if (searchQuery) scrollToCurrentMatch();
  }, [searchQuery, recomputeSearch, scrollToCurrentMatch]);

  // Keep highlights live across list re-renders (30s refresh, filter changes,
  // optimistic updates). CSS highlights don't mutate the DOM, so re-applying
  // them can't retrigger this observer — no loop.
  useEffect(() => {
    const container = searchContainerRef.current;
    if (!container) return;
    const obs = new MutationObserver(() => {
      if (searchQueryRef.current) recomputeSearch();
    });
    obs.observe(container, { childList: true, subtree: true, characterData: true });
    return () => obs.disconnect();
  }, [recomputeSearch]);
  // ─────────────────────────────────────────────────────────────────────────

  useEffect(() => {
    const el = completionModalRef.current;
    if (!el) return;
    try {
      if (completionMessage) {
        el.showOverlay?.();
      } else {
        el.hideOverlay?.();
      }
    } catch {
      // ignore
    }
  }, [completionMessage]);

  const noteModalRef = useRef<any>(null);

  useEffect(() => {
    const el = noteModalRef.current;
    if (!el) return;
    try {
      if (noteModalContent) {
        el.showOverlay?.();
      } else {
        el.hideOverlay?.();
      }
    } catch {
      // ignore
    }
  }, [noteModalContent]);

  const [moveToCutListConfirm, setMoveToCutListConfirm] = useState<
    CutListItem[] | null
  >(null);
  const moveToCutListModalRef = useRef<any>(null);

  useEffect(() => {
    const el = moveToCutListModalRef.current;
    if (!el) return;
    try {
      if (moveToCutListConfirm) {
        el.showOverlay?.();
      } else {
        el.hideOverlay?.();
      }
    } catch {
      // ignore
    }
  }, [moveToCutListConfirm]);

  // Re-sync the imperatively-opened modal overlays when the tab regains focus.
  // On a final cut the print window steals focus the instant showOverlay() runs
  // (and on a non-final cut the auto-advance can open the next line's note modal
  // right as the print window opens), which can leave App Bridge's backdrop
  // half-open — scrim painted, box not — and stuck, since the showOverlay effects
  // above only re-run when their state *changes*. Re-asserting each overlay to its
  // current state on return repaints an open modal or clears a stray scrim. This
  // is a SEPARATE listener from the token-refresh onVisible handler (does not touch
  // the auto-refresh rules); showOverlay/hideOverlay are idempotent, and an
  // already-acknowledged modal has null state → only hideOverlay, so it never re-pops.
  const completionMessageRef = useRef(completionMessage);
  completionMessageRef.current = completionMessage;
  const noteModalContentRef = useRef(noteModalContent);
  noteModalContentRef.current = noteModalContent;
  const moveToCutListConfirmRef = useRef(moveToCutListConfirm);
  moveToCutListConfirmRef.current = moveToCutListConfirm;

  useEffect(() => {
    const resyncOverlays = () => {
      if (document.visibilityState !== "visible") return;
      const syncs: Array<[any, boolean]> = [
        [completionModalRef.current, !!completionMessageRef.current],
        [noteModalRef.current, !!noteModalContentRef.current],
        [moveToCutListModalRef.current, !!moveToCutListConfirmRef.current],
      ];
      for (const [el, shouldShow] of syncs) {
        if (!el) continue;
        try {
          if (shouldShow) el.showOverlay?.();
          else el.hideOverlay?.();
        } catch {
          // ignore
        }
      }
    };
    document.addEventListener("visibilitychange", resyncOverlays);
    window.addEventListener("focus", resyncOverlays);
    return () => {
      document.removeEventListener("visibilitychange", resyncOverlays);
      window.removeEventListener("focus", resyncOverlays);
    };
  }, []);

  // Position-lock (replaces the old time-anchor `skuAnchorTimes`). The currently ACTIVE
  // SKU group is pinned in place on the main cut list. `sku` = the locked fabric; `order`
  // = the frozen list of lineItemIds captured when that group became active. As items are
  // cut they drop out (list closes up, no reshuffle); new same-SKU orders append to the
  // group's tail; everything else appends after. When the active line's SKU changes, we
  // re-capture (the old group releases and resorts). Persisted so a mid-batch reload keeps
  // the frozen position. See applyListLock + the capture effect below cutListItemsVisible.
  // True once the component has mounted in the browser. The list rows render only after
  // this (see <s-table-body>) so the server HTML can't mismatch browser-only state.
  const [hasMounted, setHasMounted] = useState(false);
  useEffect(() => {
    setHasMounted(true);
  }, []);

  const [listLock, setListLock] = useState<{
    sku: string;
    order: string[];
  } | null>(() => {
    if (typeof window === "undefined") return null;
    try {
      const stored = window.localStorage.getItem("listLock");
      if (!stored) return null;
      const parsed = JSON.parse(stored);
      if (
        parsed &&
        typeof parsed.sku === "string" &&
        Array.isArray(parsed.order)
      ) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem("listLock", JSON.stringify(listLock));
    } catch {
      // ignore
    }
  }, [listLock]);

  useEffect(() => {
    const currentRush = cutListItems.filter(
      (item) =>
        isRushOrder(item.orderTags) &&
        !hasReadyToShipTag(item) &&
        !pickedItems.has(item.lineItemId),
    );
    const currentRushOrderIds = new Set(currentRush.map((i) => i.orderId));

    if (seenRushOrderIdsRef.current === null) {
      seenRushOrderIdsRef.current = currentRushOrderIds;
      return;
    }

    const seen = seenRushOrderIdsRef.current;
    const newOrders = currentRush.filter((i) => !seen.has(i.orderId));
    if (newOrders.length === 0) return;

    const grouped = new Map<string, CutListItem[]>();
    for (const item of newOrders) {
      if (!grouped.has(item.orderId)) grouped.set(item.orderId, []);
      grouped.get(item.orderId)!.push(item);
    }

    const newAlerts: RushAlert[] = [];
    grouped.forEach((items, orderId) => {
      const skus = Array.from(
        new Set(items.map((i) => i.sku).filter((s): s is string => !!s)),
      );
      newAlerts.push({
        orderId,
        orderName: items[0].orderName,
        itemCount: items.length,
        skus,
      });
    });

    setNewRushAlerts((prev) => {
      const existing = new Set(prev.map((a) => a.orderId));
      return [...prev, ...newAlerts.filter((a) => !existing.has(a.orderId))];
    });

    const updatedSeen = new Set(seen);
    newOrders.forEach((i) => updatedSeen.add(i.orderId));
    seenRushOrderIdsRef.current = updatedSeen;
  }, [cutListItems, pickedItems]);

  useEffect(() => {
    if (newRushAlerts.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const dismissedNumericIds = new Set<string>();
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            const orderIdNum = (entry.target as HTMLElement).getAttribute(
              "data-rush-order-id",
            );
            if (orderIdNum) dismissedNumericIds.add(orderIdNum);
          }
        });
        if (dismissedNumericIds.size > 0) {
          setNewRushAlerts((prev) =>
            prev.filter(
              (a) => !dismissedNumericIds.has(a.orderId.split("/").pop() ?? ""),
            ),
          );
        }
      },
      { threshold: 0 },
    );

    const attach = () => {
      const activeOrderIds = new Set(
        newRushAlerts.map((a) => a.orderId.split("/").pop()).filter(Boolean),
      );
      activeOrderIds.forEach((orderIdNum) => {
        const els = document.querySelectorAll(
          `[data-rush-order-id="${orderIdNum}"]`,
        );
        els.forEach((el) => observer.observe(el));
      });
    };

    attach();
    const raf = requestAnimationFrame(attach);

    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [newRushAlerts]);


  useEffect(() => {
    if (!activeLineId) return;
    const t = setTimeout(() => {
      scanInputRef.current?.focus?.();
    }, 50);
    return () => clearTimeout(t);
  }, [activeLineId]);

  useEffect(() => {
    if (!activeLineId) return;
    const activeItem = cutListItems.find(
      (i) => i.lineItemId === activeLineId,
    );
    if (!activeItem) return;
    if (!activeItem.sku) return;
    if (activeItem.sku === VIRTUAL_SKU) return;
    if (isSwatch(activeItem)) return;
    const activeSku = activeItem.sku;

    setReadyToPrint((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        const other = cutListItems.find((i) => i.lineItemId === id);
        if (!other || other.sku === activeSku) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activeLineId, cutListItems]);

  // Auto-open the activation alert EVERY time a line is (re)activated, so the cutter
  // always sees the order note AND/OR the inventory warning before cutting — even if they
  // dismissed it earlier, cut other items, and came back to this line. We key off a REAL
  // change in activeLineId (tracked via a ref), not the 30s data refresh — this effect
  // also re-runs when cutListItems / pickedTodayItems change, and we must NOT let it
  // re-pop on its own while a line just stays active. Note and inventory are independent
  // signals; the modal shows whichever (or both) apply.
  const prevNoteLineIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeLineId === prevNoteLineIdRef.current) return;
    prevNoteLineIdRef.current = activeLineId;
    if (!activeLineId) return;
    const activeItem =
      cutListItems.find((i) => i.lineItemId === activeLineId) ??
      pickedTodayItems.find((i) => i.lineItemId === activeLineId);
    if (!activeItem) return;
    // Auto-pop ONLY for the order note. The inventory warning no longer opens a modal —
    // the ⚠️ CHECK INVENTORY badge on the row is sufficient (client 2026-07-21).
    const note = activeItem.orderNote;
    if (!note) return;
    setNoteModalContent({
      orderName: activeItem.orderName,
      note,
      inventoryWarning: false,
    });
  }, [activeLineId, cutListItems, pickedTodayItems]);

  useEffect(() => {
    if (getFilteredItems().length > 0 && !activeLineId) {
      setActiveLineId(getFilteredItems()[0].lineItemId);
    }
  }, [cutListItems, currentFilter, activeLineId]);

  useEffect(() => {
    const timestampInterval = setInterval(() => {
      const now = new Date();
      const diff = Math.floor((now.getTime() - lastUpdated.getTime()) / 1000);
      setSecondsSinceUpdate(diff);
    }, 1000);

    return () => clearInterval(timestampInterval);
  }, [lastUpdated]);

  const revalidatorRef = useRef(revalidator);
  revalidatorRef.current = revalidator;
  const showProductCountModalRef = useRef(showProductCountModal);
  showProductCountModalRef.current = showProductCountModal;
  const previewImageRef = useRef(previewImage);
  previewImageRef.current = previewImage;
  const barcodeInputsRef = useRef(barcodeInputs);
  barcodeInputsRef.current = barcodeInputs;

  // Force App Bridge to mint a FRESH embedded session token before each background
  // revalidation, then revalidate. Shopify session tokens expire ~60s; the old code
  // revalidated instantly on focus/interval, so a request could go out on an expired
  // token → the loader's authenticate.admin rejects it → the white "401 Unauthorized"
  // page. Priming the token first closes that race. `shopify.idToken()` is the App
  // Bridge call that returns (and refreshes) the current token.
  const primeTokenAndRevalidate = useCallback(async () => {
    if (revalidatorRef.current.state !== "idle") return;
    try {
      // Prime a fresh token, but NEVER let it block the refresh. App Bridge's idToken()
      // can HANG (never resolve) once a session has gone stale after a long idle — and if
      // we await it unconditionally, revalidate() below never runs and the list silently
      // stops updating (counter climbs past 30s forever). Race it against a 2s timeout so
      // revalidate() always fires; App Bridge still injects whatever token it has on the
      // request. If it hangs because the session is truly dead, that surfaces as a normal
      // 401 the auth-recovery path handles — far better than a frozen, stale list.
      await Promise.race([
        Promise.resolve(window.shopify?.idToken?.()),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
    } catch {
      // ignore — revalidate anyway
    }
    revalidatorRef.current.revalidate();
  }, []);

  useEffect(() => {
    const refreshInterval = setInterval(() => {
      // Do NOT gate this on `document.hidden` (reads `true` in the embedded iframe even
      // while on-screen) or on `document.activeElement`/contenteditable: the scan field
      // is a Polaris `<s-text-field>` that is ALWAYS focused and reports
      // `contenteditable="true"`, so the old activeElement heuristic thought the cutter
      // was perpetually typing and blocked every refresh (counter climbed forever; only a
      // focus/click event reset it). Detect a real in-progress scan by actual barcode
      // TEXT instead — skip only when some scan field genuinely has characters in it.
      const isTyping = Object.values(barcodeInputsRef.current).some(
        (v) => typeof v === "string" && v.length > 0,
      );

      if (isTyping) return;
      if (revalidatorRef.current.state !== "idle") return;
      if (showProductCountModalRef.current || !!previewImageRef.current) return;

      primeTokenAndRevalidate();
    }, 30000);

    return () => clearInterval(refreshInterval);
  }, [primeTokenAndRevalidate]);

  useEffect(() => {
    const onVisible = () => {
      // Tab just became visible / regained focus — the cutter is back. Prime a fresh
      // token first so this immediate refresh doesn't race an expired one.
      if (document.visibilityState === "visible") {
        primeTokenAndRevalidate();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [primeTokenAndRevalidate]);

  // Reset the "Last updated" counter whenever a background revalidation COMPLETES — not
  // only when the data happened to change. This makes it an honest "seconds since we last
  // checked Shopify", so a cutter watching a busy-but-static screen still sees it tick
  // 1→30→1 as proof the list is live-polling (new orders drop in the moment they exist).
  // Detects the revalidator returning to idle after a load.
  const prevRevalidatorState = useRef(revalidator.state);
  useEffect(() => {
    if (prevRevalidatorState.current !== "idle" && revalidator.state === "idle") {
      setLastUpdated(new Date());
    }
    prevRevalidatorState.current = revalidator.state;
  }, [revalidator.state]);

  function submitTagsAdd(orderId: string, tags: string[]) {
    markOrderMutated(orderId);
    const form = new FormData();
    form.append("intent", "tagsAdd");
    form.append("orderId", orderId);
    tags.forEach((tag) => form.append("tags", tag));
    enqueueWrite(form);
  }

  function submitTagsRemove(orderId: string, tags: string[]) {
    markOrderMutated(orderId);
    const form = new FormData();
    form.append("intent", "tagsRemove");
    form.append("orderId", orderId);
    tags.forEach((tag) => form.append("tags", tag));
    enqueueWrite(form);
  }

  function submitTagsUpdate(
    orderId: string,
    removeTags: string[],
    addTags: string[],
  ) {
    if (removeTags.length === 0 && addTags.length === 0) return;
    markOrderMutated(orderId);
    const form = new FormData();
    form.append("intent", "tagsUpdate");
    form.append("orderId", orderId);
    removeTags.forEach((tag) => form.append("removeTags", tag));
    addTags.forEach((tag) => form.append("addTags", tag));
    enqueueWrite(form);
  }

  // Natural chronological key. Position stability is now handled by the position-lock
  // (applyListLock), not by rewriting this time — so it just returns the order's own time.
  const effectiveCreatedAt = (item: CutListItem): number => {
    return new Date(item.orderCreatedAt).getTime();
  };

  const applyCustomerBatchingSort = (items: CutListItem[]): CutListItem[] => {
    const customerGroups = new Map<string, CutListItem[]>();

    for (const item of items) {
      const key = item.customerId || "guest";
      if (!customerGroups.has(key)) {
        customerGroups.set(key, []);
      }
      customerGroups.get(key)!.push(item);
    }

    const customerGroupsWithLatest = Array.from(customerGroups.entries()).map(
      ([customerId, items]) => {
        const latestTime = Math.max(...items.map((i) => effectiveCreatedAt(i)));
        return { customerId, items, latestTime };
      },
    );

    customerGroupsWithLatest.sort((a, b) => a.latestTime - b.latestTime);

    const sortedItems: CutListItem[] = [];
    for (const group of customerGroupsWithLatest) {
      group.items.sort((a, b) => effectiveCreatedAt(a) - effectiveCreatedAt(b));
      sortedItems.push(...group.items);
    }

    const skuGroups = new Map<string, CutListItem[]>();
    for (const item of sortedItems) {
      if (!skuGroups.has(item.sku)) {
        skuGroups.set(item.sku, []);
      }
      skuGroups.get(item.sku)!.push(item);
    }

    const finalItems: CutListItem[] = [];
    const processedSkus = new Set<string>();

    for (const item of sortedItems) {
      if (processedSkus.has(item.sku)) continue;

      const skuGroup = skuGroups.get(item.sku)!;
      skuGroup.sort((a, b) => effectiveCreatedAt(a) - effectiveCreatedAt(b));
      finalItems.push(...skuGroup);
      processedSkus.add(item.sku);
    }

    return finalItems;
  };

  const applyCustomerOnlySort = (items: CutListItem[]): CutListItem[] => {
    const customerGroups = new Map<string, CutListItem[]>();
  
    for (const item of items) {
      const key = item.customerId || "guest";
      if (!customerGroups.has(key)) {
        customerGroups.set(key, []);
      }
      customerGroups.get(key)!.push(item);
    }
  
    const customerGroupsWithLatest = Array.from(customerGroups.entries()).map(
      ([customerId, items]) => {
        const latestTime = Math.max(
          ...items.map((i) => new Date(i.orderCreatedAt).getTime()),
        );
        return { customerId, items, latestTime };
      },
    );
  
    customerGroupsWithLatest.sort((a, b) => a.latestTime - b.latestTime);
  
    const sortedItems: CutListItem[] = [];
    for (const group of customerGroupsWithLatest) {
      group.items.sort(
        (a, b) =>
          new Date(a.orderCreatedAt).getTime() -
          new Date(b.orderCreatedAt).getTime(),
      );
      sortedItems.push(...group.items);
    }
  
    return sortedItems;
  };

  const applyRushFirstSort = (items: CutListItem[]): CutListItem[] => {
    const rushOrderIds = new Set(
      items.filter((item) => isRushOrder(item.orderTags)).map((o) => o.orderId),
    );
    const rushSkus = new Set(
      items
        .filter((item) => rushOrderIds.has(item.orderId) && item.sku)
        .map((item) => item.sku),
    );

    const topItems = items.filter(
      (item) => rushOrderIds.has(item.orderId) || rushSkus.has(item.sku),
    );
    const remainingItems = items.filter(
      (item) => !rushOrderIds.has(item.orderId) && !rushSkus.has(item.sku),
    );

    const topSkuGroups = new Map<string, CutListItem[]>();
    for (const item of topItems) {
      const key = item.sku || `__no_sku__${item.lineItemId}`;
      if (!topSkuGroups.has(key)) topSkuGroups.set(key, []);
      topSkuGroups.get(key)!.push(item);
    }

    const sortedTopGroups = Array.from(topSkuGroups.values()).map((group) => {
      group.sort((a, b) => effectiveCreatedAt(a) - effectiveCreatedAt(b));
      return group;
    });
    sortedTopGroups.sort(
      (a, b) => effectiveCreatedAt(a[0]) - effectiveCreatedAt(b[0]),
    );

    const sortedRemaining = applyCustomerBatchingSort(remainingItems);
    return [...sortedTopGroups.flat(), ...sortedRemaining];
  };

  const processRushItems = (items: CutListItem[]): CutListItem[] => {
    return [...items].sort(
      (a, b) =>
        new Date(a.orderCreatedAt).getTime() -
        new Date(b.orderCreatedAt).getTime(),
    );
  };

  // Case-insensitive: some variants are named "By The Yard" (capital T), which the
  // old exact-case match missed -> the line showed/printed units instead of yards.
  const isByTheYard = (variantTitle: string | null | undefined) =>
    !!variantTitle?.toLowerCase().includes("by the yard");

  const getVariantTypeBadge = (variantTitle: string | null) => {
    if (!variantTitle) return null;

    if (isByTheYard(variantTitle)) {
      return <s-badge tone="info">By the Yard</s-badge>;
    } else if (variantTitle.includes("Swatch Sample")) {
      return <s-badge tone="warning">Swatch Sample</s-badge>;
    } else if (variantTitle.includes("Panel")) {
      return <s-badge tone="caution">Panel</s-badge>;
    } else if (variantTitle.includes("Yard Piece")) {
      return <s-badge tone="success">{variantTitle}</s-badge>;
    }
    return null;
  };

  const formatQuantity = (quantity: number, variantTitle: string | null) => {
    if (isByTheYard(variantTitle)) {
      return (
        <s-stack gap="small">
          <span style={{ fontSize: "1.25em", fontWeight: 700 }}>
            {(quantity / 4).toFixed(2)} yds
          </span>
          <s-text>{quantity} units</s-text>
        </s-stack>
      );
    }
    return <s-text>{quantity} units</s-text>;
  };

  const formatTimestamp = (timestamp: string) => {
    const date = new Date(timestamp);
    return date.toLocaleString();
  };

  function formatEasternTagTimestamp(date: Date = new Date()): string {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
      timeZoneName: "short",
    }).formatToParts(date);
    const get = (type: string) =>
      parts.find((p) => p.type === type)?.value ?? "";
    return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")} ${get("dayPeriod")} ${get("timeZoneName")}`;
  }

  function isRushOrder(orderTags: string[]): boolean {
    return orderTags.some((tag) => tag.toLowerCase() === "rush");
  }

  function hasReadyToShipTag(item: CutListItem): boolean {
    const numericId = item.lineItemId.split("/").pop();
    if (!numericId) return false;
    const tag = `ready-to-ship:${numericId}`.toLowerCase();
    return item.orderTags.some((t) => t.toLowerCase() === tag);
  }

  function hasSkippedTag(item: CutListItem): boolean {
    const numericId = item.lineItemId.split("/").pop();
    if (!numericId) return false;
    const tag = `skipped:${numericId}`.toLowerCase();
    return item.orderTags.some((t) => t.toLowerCase() === tag);
  }

  function skippedTagFor(item: CutListItem): string | null {
    const numericId = item.lineItemId.split("/").pop();
    if (!numericId) return null;
    return `skipped:${numericId}`;
  }

  function isSwatch(item: CutListItem): boolean {
    if (item.variantTitle?.toLowerCase().includes("swatch sample")) return true;
    if (item.sku.toLowerCase().includes("swatch")) return true;
    if (item.fabricLength?.toLowerCase().includes("swatch sample")) return true;
    return false;
  }

  // A roll end is a normal "fabric by yard" product sold as a fixed remnant via a
  // "XX.XX Yard Piece" Fabric Length variant. The legacy `productType === "roll end"`
  // signal is deprecated (roll ends now carry productType "fabric by yard"), so detect
  // by the variant/fabric-length name only.
  function isRollEnd(item: CutListItem): boolean {
    if (item.variantTitle?.toLowerCase().includes("yard piece")) return true;
    if (item.fabricLength?.toLowerCase().includes("yard piece")) return true;
    return false;
  }

  // "Check inventory" warning: cutting this line brings the fabric to 0 or negative.
  // `inventoryQuantity` is AVAILABLE stock (already net of what orders committed), so a
  // value of 0 or below is exactly that condition — no need to subtract the line quantity
  // again (that would double-count the order). Null = variant doesn't report inventory →
  // no warning. Fully independent of the order-note logic.
  // Excludes swatches ("Swatch Bundle") and roll ends ("X.XX Yard Piece"): both are
  // one-off/sample stock that naturally sits at/near 0, so the warning is noise there
  // (client 2026-07-21).
  function hasInventoryWarning(item: CutListItem): boolean {
    if (isSwatch(item) || isRollEnd(item)) return false;
    return item.inventoryQuantity != null && item.inventoryQuantity <= 0;
  }

  // Unique order IDs whose ORIGINAL composition — every real line as submitted,
  // INCLUDING lines already cut / marked ready-to-ship — fully matches `predicate`,
  // and that still have at least one uncut line (something left to pick). Evaluated
  // over the whole order, NOT the ready-to-ship-filtered cut list, so a mixed order
  // whose other line type happens to be done never qualifies. Cutters handle truly
  // single-type orders (all swatches / all roll ends) differently, so "only" must mean
  // only-at-order-submit. Used by both the "Only Orders" counts and their filters so a
  // count and its filtered list can't drift.
  const getFullOrderOnlyIds = (
    predicate: (item: CutListItem) => boolean,
  ): Set<string> => {
    const composition = new Map<string, CutListItem[]>();
    for (const item of cutListItems) {
      if (item.sku === VIRTUAL_SKU) continue;
      if (!composition.has(item.orderId)) composition.set(item.orderId, []);
      composition.get(item.orderId)!.push(item);
    }
    const result = new Set<string>();
    composition.forEach((items, orderId) => {
      const allMatch = items.every((item) => predicate(item));
      const hasUncut = items.some((item) => !pickedItems.has(item.lineItemId));
      if (allMatch && hasUncut) result.add(orderId);
    });
    return result;
  };

  function isSilkSwatchNeedingSubstitute(item: CutListItem): boolean {
    if (!isSwatch(item)) return false;
    const title = item.productTitle?.toLowerCase() ?? "";
    if (!title.includes("silk")) return false;
    if (title.includes("crepe de chine")) return false;
    if ((item.colorCode ?? "").trim() === "101") return false;
    if (!item.colorCode || !item.productId) return false;
    return true;
  }

  type SubstitutePayload = {
    productTitle: string;
    variantTitle: string | null;
    sku: string;
    barcode: string | null;
    colorCode: string | null;
  };

  type SubstituteResult = {
    productId: string;
    colorCode: string;
    substituteA: SubstitutePayload | null;
    substituteB: SubstitutePayload | null;
  };

  async function resolveSilkSubstitutes(
    items: CutListItem[],
  ): Promise<Map<string, SubstituteResult>> {
    console.log(
      "[silk] resolveSilkSubstitutes called with items",
      items.map((i) => ({
        lineItemId: i.lineItemId,
        productTitle: i.productTitle,
        variantTitle: i.variantTitle,
        sku: i.sku,
        productId: i.productId,
        colorCode: i.colorCode,
        isSwatch: isSwatch(i),
        needsSubstitute: isSilkSwatchNeedingSubstitute(i),
      })),
    );
    const needs = items.filter(isSilkSwatchNeedingSubstitute);
    console.log("[silk] items needing substitute", needs.length);
    if (needs.length === 0) return new Map();

    const seen = new Set<string>();
    const inputs: Array<{ productId: string; colorCode: string }> = [];
    for (const it of needs) {
      const key = `${it.productId}::${it.colorCode}`;
      if (seen.has(key)) continue;
      seen.add(key);
      inputs.push({ productId: it.productId, colorCode: it.colorCode! });
    }

    const form = new FormData();
    form.append("items", JSON.stringify(inputs));

    const resp = await fetch(
      `/api/silk-substitutes${window.location.search}`,
      {
        method: "POST",
        body: form,
      },
    );
    const json: any = await resp.json().catch(() => null);
    const results: SubstituteResult[] = json?.results ?? [];
    console.log("[silk] resolver inputs", inputs);
    console.log("[silk] resolver results", results);

    const map = new Map<string, SubstituteResult>();
    for (const r of results) {
      map.set(`${r.productId}::${r.colorCode}`, r);
    }
    return map;
  }

  function expandSilkSwatchForPrint(
    item: CutListItem,
    substitutes: Map<string, SubstituteResult>,
  ) {
    const baseItem = {
      productTitle: item.productTitle,
      variantTitle: item.variantTitle,
      quantity: item.quantity,
      sku: item.sku,
      barcode: item.barcode,
      colorCode: item.colorCode || null,
    };

    const itemIsSwatch = isSwatch(item);
    const repeatCount = itemIsSwatch ? Math.max(1, item.quantity) : 1;

    const repeatPerUnit = (labels: typeof baseItem[]) => {
      if (!itemIsSwatch) return labels;
      const out: typeof baseItem[] = [];
      for (const label of labels) {
        for (let i = 0; i < repeatCount; i++) {
          out.push({ ...label, quantity: 1 });
        }
      }
      return out;
    };

    if (!isSilkSwatchNeedingSubstitute(item)) return repeatPerUnit([baseItem]);

    const key = `${item.productId}::${item.colorCode}`;
    const res = substitutes.get(key);
    if (!res) return repeatPerUnit([baseItem]);

    const labels: typeof baseItem[] = [];
    if (res.substituteA) {
      labels.push({
        productTitle: res.substituteA.productTitle,
        variantTitle: res.substituteA.variantTitle,
        quantity: item.quantity,
        sku: res.substituteA.sku,
        barcode: res.substituteA.barcode,
        colorCode: res.substituteA.colorCode,
      });
    }
    if (res.substituteB) {
      labels.push({
        productTitle: res.substituteB.productTitle,
        variantTitle: res.substituteB.variantTitle,
        quantity: item.quantity,
        sku: res.substituteB.sku,
        barcode: res.substituteB.barcode,
        colorCode: res.substituteB.colorCode,
      });
    }
    return repeatPerUnit(labels.length > 0 ? labels : [baseItem]);
  }

  function isItemCut(item: CutListItem): boolean {
    const isOrderFullyPicked = item.orderTags.some(
      (t) => t.toLowerCase() === "picked",
    );
    if (isOrderFullyPicked) return true;

    const numericId = item.lineItemId.split("/").pop();
    if (!numericId) return false;
    return item.orderTags.some((t) => isPickedLineTagFor(t, numericId));
  }

  const skipItem = (item: CutListItem, options?: { fromHistory?: boolean }) => {
    const tag = skippedTagFor(item);
    if (!tag) return;
    submitTagsUpdate(item.orderId, [], [tag]);
    setCutListItems((prev) =>
      prev.map((i) =>
        i.lineItemId === item.lineItemId
          ? { ...i, orderTags: Array.from(new Set([...i.orderTags, tag])) }
          : i,
      ),
    );
    setSkippedItems((prev) => new Set(prev).add(item.lineItemId));

    if (activeLineId === item.lineItemId) {
      const itemsNow = getFilteredItems();
      const currentIndex = itemsNow.findIndex(
        (i) => i.lineItemId === item.lineItemId,
      );
      const nextItem = itemsNow[currentIndex + 1];
      if (nextItem) {
        setActiveLineId(nextItem.lineItemId);
      }
    }

    if (!options?.fromHistory) {
      pushAction({
        id: `${Date.now()}-${item.lineItemId}`,
        type: "skip",
        description: `Skip — ${item.orderName} ${item.sku || ""}`.trim(),
        lineItemIds: [item.lineItemId],
        orderId: item.orderId,
      });
    }
  };

  const unskipItem = (item: CutListItem, options?: { fromHistory?: boolean }) => {
    const tag = skippedTagFor(item);
    if (!tag) return;
    const tagLower = tag.toLowerCase();
    submitTagsUpdate(item.orderId, [tag], []);
    setCutListItems((prev) =>
      prev.map((i) =>
        i.lineItemId === item.lineItemId
          ? {
              ...i,
              orderTags: i.orderTags.filter(
                (t) => t.toLowerCase() !== tagLower,
              ),
            }
          : i,
      ),
    );
    setSkippedItems((prev) => {
      const next = new Set(prev);
      next.delete(item.lineItemId);
      return next;
    });

    if (!options?.fromHistory) {
      pushAction({
        id: `${Date.now()}-${item.lineItemId}`,
        type: "unskip",
        description: `Unskip — ${item.orderName} ${item.sku || ""}`.trim(),
        lineItemIds: [item.lineItemId],
        orderId: item.orderId,
      });
    }
  };

  const getPickedByName = (item: CutListItem): string => {
    const numericId = item.lineItemId.split("/").pop();
    if (numericId) {
      const prefix = `cut-by:${numericId}_`.toLowerCase();
      for (const tag of item.orderTags) {
        if (tag.toLowerCase().startsWith(prefix)) {
          return tag.substring(prefix.length);
        }
      }
    }
    const excludeTags = ["picked", "partially picked", "printed", "rush"];
    const isoDatePattern = /^\d{4}-\d{2}-\d{2}/;
    for (const tag of item.orderTags) {
      const lower = tag.toLowerCase();
      if (lower.startsWith("cut-by:") || isAnyPickedLineTag(tag)) continue;
      if (!excludeTags.includes(lower) && !isoDatePattern.test(tag)) {
        return tag;
      }
    }
    return employeeName;
  };

  const cutListItemsVisible = cutListItems.filter(
    (item) =>
      !hasReadyToShipTag(item) && !pickedItems.has(item.lineItemId),
  );

  // The main list's NATURAL (unlocked) order — sorted the normal way. The position-lock is
  // layered on top of this, and the capture effect snapshots THIS when the active group
  // changes.
  const naturalAllItems = useMemo(() => {
    const working = cutListItems.filter(
      (item) =>
        !hasReadyToShipTag(item) &&
        !pickedItems.has(item.lineItemId) &&
        !skippedItems.has(item.lineItemId),
    );
    return applyRushFirstSort(working);
  }, [cutListItems, pickedItems, skippedItems]);

  // Capture / move the position-lock as the active fabric changes: when the active line's
  // SKU differs from the locked one, snapshot the current natural order and pin that group.
  // Same SKU still active → keep the frozen order (don't re-capture on data changes), so
  // the group holds its slot while you cut it. Swatches/virtual don't lock.
  useEffect(() => {
    if (!activeLineId) return;
    const activeItem =
      cutListItems.find((i) => i.lineItemId === activeLineId) ??
      pickedTodayItems.find((i) => i.lineItemId === activeLineId);
    if (!activeItem || !activeItem.sku || activeItem.sku === VIRTUAL_SKU) return;
    if (isSwatch(activeItem)) return;
    setListLock((prev) => {
      if (prev?.sku === activeItem.sku) return prev;
      return {
        sku: activeItem.sku,
        order: naturalAllItems.map((i) => i.lineItemId),
      };
    });
  }, [activeLineId, naturalAllItems, cutListItems, pickedTodayItems]);

  // Layer the position-lock onto a naturally-sorted list: render the locked group's frozen
  // order in place (items no longer present drop out — the list closes up, no reshuffle),
  // then place items NOT in the frozen order — a new SAME-SKU cut appends to the locked
  // group's tail (cut it while the fabric's out); everything else appends after.
  const applyListLock = (items: CutListItem[]): CutListItem[] => {
    if (!listLock) return items;
    const byId = new Map(items.map((i) => [i.lineItemId, i]));
    const used = new Set<string>();
    const result: CutListItem[] = [];
    for (const id of listLock.order) {
      const it = byId.get(id);
      if (it) {
        result.push(it);
        used.add(id);
      }
    }
    for (const ni of items) {
      if (used.has(ni.lineItemId)) continue;
      if (ni.sku === listLock.sku && !isSwatch(ni)) {
        let insertAt = -1;
        for (let k = result.length - 1; k >= 0; k--) {
          if (result[k].sku === listLock.sku) {
            insertAt = k + 1;
            break;
          }
        }
        if (insertAt >= 0) result.splice(insertAt, 0, ni);
        else result.push(ni);
      } else {
        result.push(ni);
      }
    }
    return result;
  };

  const getFilteredItems = (): CutListItem[] => {
    if (currentFilter === "pickedToday") {
      const items = pickedTodayItems.filter((item) => {
        if (!isItemCut(item)) return false;
        if (item.quantity === 0) return false;
        const orderFullyPicked = item.orderTags.some(
          (t) => t.toLowerCase() === "picked",
        );
        if (orderFullyPicked) return false;
        return true;
      });
      const orderGroups = new Map<string, CutListItem[]>();
      for (const item of items) {
        if (!orderGroups.has(item.orderId)) {
          orderGroups.set(item.orderId, []);
        }
        orderGroups.get(item.orderId)!.push(item);
      }
      // Sort key = the order's most-recent cut. Prefer the client-side stamp (updated on
      // EVERY cut this session); fall back to the latest parseable timestamp tag (which
      // only covers first/final cut) for orders cut before a reload.
      const latestTagTime = (group: CutListItem[]): number => {
        let latest = new Date(group[0].orderCreatedAt).getTime();
        for (const tag of group[0].orderTags) {
          const t = new Date(tag).getTime();
          if (!isNaN(t)) latest = Math.max(latest, t);
        }
        return latest;
      };
      const cutRecency = (group: CutListItem[]): number =>
        orderLastCutAt[group[0].orderId] ?? latestTagTime(group);
      const sortedGroups = Array.from(orderGroups.values()).sort(
        (a, b) => cutRecency(b) - cutRecency(a),
      );
      return sortedGroups.flat();
    }

    if (currentFilter === "rush") {
      return processRushItems(rushOrders);
    }

    if (currentFilter === "multiple") {
      const multipleItems = cutListItemsVisible.filter((item) =>
        item.orderTags.some((t) => t.toLowerCase() === "multiple orders"),
      );

      return applyCustomerOnlySort(multipleItems);
    }

    if (currentFilter === "localPickup") {
      const localPickupItems = cutListItemsVisible.filter((item) =>
        item.orderTags.some((t) => t.toLowerCase() === "local pickup"),
      );
      return applyRushFirstSort(localPickupItems);
    }

    if (currentFilter === "hold") {
      // holdItems spans the cut list AND picked-today, so fully-cut held orders (tagged
      // `picked`, absent from the main query) still show here instead of vanishing.
      return applyCustomerOnlySort(holdItems);
    }

    if (currentFilter === "readyToShip") {
      const readyItems = pickedTodayItems.filter(
        (item) =>
          (item.orderTags.some((t) => t.toLowerCase() === "picked") ||
            hasReadyToShipTag(item)) &&
          !item.hasHold &&
          item.quantity > 0 &&
          item.displayFulfillmentStatus !== "READY_FOR_PICKUP",
      );
      const orderGroups = new Map<string, CutListItem[]>();
      for (const item of readyItems) {
        if (!orderGroups.has(item.orderId)) {
          orderGroups.set(item.orderId, []);
        }
        orderGroups.get(item.orderId)!.push(item);
      }
      const sortedGroups = Array.from(orderGroups.values()).sort(
        (a, b) =>
          new Date(a[0].orderCreatedAt).getTime() -
          new Date(b[0].orderCreatedAt).getTime(),
      );
      return sortedGroups.flat();
    }

    const workingItems = cutListItemsVisible.filter(
      (item) => !skippedItems.has(item.lineItemId),
    );
    const heldItems = cutListItemsVisible.filter((item) =>
      skippedItems.has(item.lineItemId),
    );

    const applySkippedSort = (items: CutListItem[]): CutListItem[] => {
      const skuGroups = new Map<string, CutListItem[]>();
      for (const item of items) {
        const key = item.sku || `__no_sku__${item.lineItemId}`;
        if (!skuGroups.has(key)) skuGroups.set(key, []);
        skuGroups.get(key)!.push(item);
      }
      const sortedGroups = Array.from(skuGroups.values()).map((group) => {
        group.sort(
          (a, b) =>
            new Date(a.orderCreatedAt).getTime() -
            new Date(b.orderCreatedAt).getTime(),
        );
        return group;
      });
      sortedGroups.sort(
        (a, b) =>
          new Date(a[0].orderCreatedAt).getTime() -
          new Date(b[0].orderCreatedAt).getTime(),
      );
      return sortedGroups.flat();
    };

    const sortedHeld = applySkippedSort(heldItems);
    // Use the memoized natural order so the rendered order matches exactly what the
    // position-lock capture effect snapshotted (they must agree). Equivalent to
    // applyRushFirstSort(workingItems).
    const allItems = naturalAllItems;

    if (currentFilter === "rollEnds") {
      const rollEndOrders = getFullOrderOnlyIds(isRollEnd);
      return allItems.filter((item) => rollEndOrders.has(item.orderId));
    }

    if (currentFilter === "swatches") {
      const swatchOrders = getFullOrderOnlyIds(isSwatch);
      return allItems.filter((item) => swatchOrders.has(item.orderId));
    }

    if (currentFilter === "totalSwatches") {
      return allItems.filter((item) => isSwatch(item));
    }

    // Pin the active fabric's group in place (position-lock) — but RUSH ALWAYS STAYS AT THE
    // TOP regardless of the lock. Rush-to-top is a LOCKED behavior (customers paid for it)
    // and must never be displaced by the lock. So: apply the lock, then float rush (rush
    // orders + items sharing a rush order's SKU) back to the top, preserving each part's
    // pinned order. New rush arriving mid-lock therefore appears at the top, not the bottom.
    const pinned = applyListLock(allItems);
    const rushOrderIds = new Set(
      pinned.filter((i) => isRushOrder(i.orderTags)).map((i) => i.orderId),
    );
    const rushSkus = new Set(
      pinned
        .filter((i) => rushOrderIds.has(i.orderId) && i.sku)
        .map((i) => i.sku),
    );
    const isRushItem = (i: CutListItem) =>
      rushOrderIds.has(i.orderId) || (!!i.sku && rushSkus.has(i.sku));
    const rushPart = pinned.filter(isRushItem);
    const restPart = pinned.filter((i) => !isRushItem(i));
    return [...sortedHeld, ...rushPart, ...restPart];
  };

  const getSummaryStats = () => {
    const filteredCutListItems = cutListItems.filter(
      (item) => item.sku !== VIRTUAL_SKU && !hasReadyToShipTag(item),
    );
    const uncutItems = filteredCutListItems.filter(
      (item) => !pickedItems.has(item.lineItemId),
    );
    // "Total Orders to Pick": unique orders that still have at least one uncut
    // line. Derived from uncutItems (not all items) so an order whose lines are
    // all cut — but still lingering in the list — isn't counted.
    const uniqueOrders = new Set(uncutItems.map((i) => i.orderId));
    // "Total Cuts to Pick": one cut per uncut line item (NOT unit quantity — a "5 yard"
    // line is one cut), EXCEPT an order's swatches all bundle into a single cut. This
    // mirrors the list, which renders all of an order's swatches as one bundle row, so
    // the count equals the number of rows the cutter sees.
    const nonSwatchCuts = uncutItems.filter((item) => !isSwatch(item)).length;
    const swatchBundleOrders = new Set(
      uncutItems.filter((item) => isSwatch(item)).map((item) => item.orderId),
    );
    const totalCuts = nonSwatchCuts + swatchBundleOrders.size;

    // Roll-ends-only and swatches-only both use the strict original-composition rule
    // (getFullOrderOnlyIds): only orders that were single-type AT ORDER SUBMIT, with at
    // least one uncut line. A mixed order reduced to one type by cutting never counts.
    const rollEndsOnlyCount = getFullOrderOnlyIds(isRollEnd).size;
    const swatchesOnlyCount = getFullOrderOnlyIds(isSwatch).size;

    const cutLogItems = pickedTodayItems.filter((item) => {
      if (item.sku === VIRTUAL_SKU) return false;
      if (!isItemCut(item)) return false;
      if (item.quantity === 0) return false;
      const orderFullyPicked = item.orderTags.some(
        (t) => t.toLowerCase() === "picked",
      );
      if (orderFullyPicked) return false;
      return true;
    });
    const uniqueCutLogOrders = new Set(
      cutLogItems.map((item) => item.orderId),
    );

    const readyToShipOrders = new Set(
      pickedTodayItems
        .filter((item) => {
          if (item.sku === VIRTUAL_SKU) return false;
          if (item.hasHold) return false;
          if (item.quantity === 0) return false;
          if (item.displayFulfillmentStatus === "READY_FOR_PICKUP") return false;
          const orderFullyPicked = item.orderTags.some(
            (t) => t.toLowerCase() === "picked",
          );
          return orderFullyPicked || hasReadyToShipTag(item);
        })
        .map((item) => item.orderId),
    );

    // "Total Swatches to Pick": one per swatch BUNDLE (an order's swatches are bundled
    // into a single cut row, regardless of how many swatch SKUs), across every order —
    // swatch-only or mixed. This is the same per-order set used for Total Cuts, so the
    // number equals the bundle rows shown in the totalSwatches filter list. Excludes
    // picked / ready-to-ship lines, so a swatch cut from anywhere drops off.
    const totalSwatchesCount = swatchBundleOrders.size;

    // "Local Pickup": unique orders tagged `local pickup` (17 line items still = 1).
    // Built from cutListItemsVisible (excludes picked + ready-to-ship) so as lines are
    // cut they drop to the Log, and once the whole order is cut it leaves this count for
    // Ready to Ship — matching the filter list.
    const localPickupOrders = new Set(
      cutListItemsVisible
        .filter((item) =>
          item.orderTags.some((t) => t.toLowerCase() === "local pickup"),
        )
        .map((item) => item.orderId),
    );

    // "Customers with Multiple Orders": one per UNIQUE customer flagged with the
    // order-level `multiple orders` tag, regardless of how many orders / line items /
    // units they have. Built from cutListItemsVisible (excludes picked + ready-to-ship)
    // so a customer whose work is all done drops off, matching the filter list.
    const multipleOrderCustomers = new Set(
      cutListItemsVisible
        .filter((item) =>
          item.orderTags.some((t) => t.toLowerCase() === "multiple orders"),
        )
        .map((item) => item.customerId || "guest"),
    );

    // "Fulfillment Hold": unique orders on a Shopify native fulfillment hold (hasHold).
    // Counted from holdItems (cut list + picked-today) so held orders stay counted in
    // any cut state — including FULLY-cut ones, which are tagged `picked` and therefore
    // absent from the main cut-list query. A held order can't ship, so it must not vanish.
    const holdOrders = new Set(holdItems.map((item) => item.orderId));

    return {
      // Unique ORDERS with the rush label (not line items — a rush order with 2 lines is
      // still 1). `rushOrders` itself stays line-item-level for the rush filter list.
      rushOrders: new Set(rushOrders.map((i) => i.orderId)).size,
      ordersCutLog: uniqueCutLogOrders.size,
      itemsCutLog: cutLogItems.length,
      totalOrders: uniqueOrders.size,
      totalCuts,
      rollEndsOnly: rollEndsOnlyCount,
      swatchesOnly: swatchesOnlyCount,
      totalSwatches: totalSwatchesCount,
      readyToShip: readyToShipOrders.size,
      localPickup: localPickupOrders.size,
      multipleOrderCustomers: multipleOrderCustomers.size,
      hold: holdOrders.size,
    };
  };

  const handleProductCountClick = (item: CutListItem) => {
    setProductCountModalItems(item.allLineItems);
    setProductCountModalOrderName(item.orderName);
    setShowProductCountModal(true);
  };

  const handleBarcodeScan = async (
    itemKey: string,
    value: string,
    item: CutListItem,
  ) => {
    setBarcodeInputs((prev) => ({ ...prev, [itemKey]: value }));
    setBarcodeErrors((prev) => {
      const next = { ...prev };
      delete next[itemKey];
      return next;
    });

    if (!value) return;

    if (!item.barcode && !item.sku) {
      setBarcodeErrors((prev) => ({ ...prev, [itemKey]: "NO_BARCODE" }));
      return;
    }

    const matchesBarcode = !!item.barcode && value === item.barcode;
    const matchesSku = !!item.sku && value === item.sku;
    if (!matchesBarcode && !matchesSku) {
      setBarcodeErrors((prev) => ({ ...prev, [itemKey]: "MISMATCH" }));
      return;
    }

    setReadyToPrint((prev) => new Set(prev).add(item.lineItemId));
    setBarcodeInputs((prev) => ({ ...prev, [itemKey]: "" }));
    // Note: the order-note modal opens on line activation (see the activeLineId
    // effect), not here — so the cutter sees it before scanning, only once.
  };

  const upsertOrderInPickedToday = (
    orderId: string,
    tagsToAdd: string[],
    tagsToRemoveFromOrder: string[] = [],
  ) => {
    setPickedTodayItems((prev) => {
      const applyTagChanges = (existing: string[]) =>
        Array.from(
          new Set([
            ...existing.filter((t) => !tagsToRemoveFromOrder.includes(t)),
            ...tagsToAdd,
          ]),
        );

      const exists = prev.some((i) => i.orderId === orderId);
      if (exists) {
        return prev.map((i) =>
          i.orderId === orderId
            ? { ...i, orderTags: applyTagChanges(i.orderTags) }
            : i,
        );
      }
      const newOrderItems = cutListItems
        .filter((i) => i.orderId === orderId)
        .map((i) => ({ ...i, orderTags: applyTagChanges(i.orderTags) }));
      return [...prev, ...newOrderItems];
    });
  };

  const openPrint = async (
    item: CutListItem,
    includeBin: boolean,
    options?: { skipWindow?: boolean; skipCut?: boolean; fromHistory?: boolean },
  ) => {
    const skipWindow = options?.skipWindow ?? false;
    const skipCut = options?.skipCut ?? false;
    const fromHistory = options?.fromHistory ?? false;
    const includeCut = !skipCut;

    if (!fromHistory && !skipCut) {
      pushAction({
        id: `${Date.now()}-${item.lineItemId}`,
        type: "print",
        description: `Print — ${item.orderName} ${item.sku || ""}`.trim(),
        lineItemIds: [item.lineItemId],
        orderId: item.orderId,
        includeBin,
      });
    }

    // Record the cut synchronously BEFORE any await. A React Router fetcher
    // submission must fire within the click handler's synchronous run; calling
    // it after `await resolveSilkSubstitutes` drops the write so the cut never
    // persists and the line returns to the list. Substitutes are only needed for
    // the printed labels, so they are resolved after the cut is recorded.
    const orderItems = cutListItems.filter((i) => i.orderId === item.orderId);
    const pickedCount = orderItems.filter(
      (i) => pickedItems.has(i.lineItemId) || i.lineItemId === item.lineItemId,
    ).length;
    const totalCount = orderItems.filter((i) => i.sku !== VIRTUAL_SKU).length;
    const timestamp = formatEasternTagTimestamp();
    const numericLineId = item.lineItemId.split("/").pop() || item.lineItemId;
    const lineItemTag = pickedLineTag(numericLineId, item.sku);
    // Keep cut-by under Shopify's 40-char tag limit: "cut-by:" + 14-digit id + "_"
    // already uses 22 chars, leaving ~18 for the name.
    const cutByName = (employeeName || "Unknown")
      .replace(/,/g, "")
      .trim()
      .slice(0, 16);
    const cutByTag = `cut-by:${numericLineId}_${cutByName}`;
    const orderHadPrintedTag = item.orderTags.some(
      (t) => t.toLowerCase() === "printed",
    );
    const printedTag = includeBin && !orderHadPrintedTag ? ["printed"] : [];

    if (pickedCount === totalCount) {
      const tagsToAdd = ["picked", timestamp, lineItemTag, cutByTag, ...printedTag];
      submitTagsUpdate(item.orderId, ["partially picked"], tagsToAdd);

      setCutListItems((prev) =>
        prev.map((i) =>
          i.orderId === item.orderId
            ? {
                ...i,
                orderTags: Array.from(
                  new Set([
                    ...i.orderTags.filter((tag) => tag !== "partially picked"),
                    ...tagsToAdd,
                  ]),
                ),
              }
            : i,
        ),
      );
      upsertOrderInPickedToday(item.orderId, tagsToAdd, ["partially picked"]);

      setCompletionMessage(
        `Order ${item.orderName} is complete. All items cut.`,
      );
    } else if (pickedCount === 1) {
      const tagsToAdd = [
        "partially picked",
        timestamp,
        lineItemTag,
        cutByTag,
        ...printedTag,
      ];
      submitTagsAdd(item.orderId, tagsToAdd);

      setCutListItems((prev) =>
        prev.map((i) =>
          i.orderId === item.orderId
            ? {
                ...i,
                orderTags: Array.from(new Set([...i.orderTags, ...tagsToAdd])),
              }
            : i,
        ),
      );
      upsertOrderInPickedToday(item.orderId, tagsToAdd);
    } else {
      const tagsToAdd = [lineItemTag, cutByTag, ...printedTag];
      submitTagsAdd(item.orderId, tagsToAdd);

      setCutListItems((prev) =>
        prev.map((i) =>
          i.orderId === item.orderId
            ? {
                ...i,
                orderTags: Array.from(new Set([...i.orderTags, ...tagsToAdd])),
              }
            : i,
        ),
      );
      upsertOrderInPickedToday(item.orderId, tagsToAdd);
    }

    setPickedItems((prev) => new Set(prev).add(item.lineItemId));
    setPrintedLines((prev) => new Set(prev).add(item.lineItemId));
    setReadyToPrint((prev) => {
      const next = new Set(prev);
      next.delete(item.lineItemId);
      return next;
    });

    submitLogCut([
      {
        orderId: item.orderId,
        orderName: item.orderName,
        lineItemId: item.lineItemId,
        sku: item.sku || null,
      },
    ]);

    const substitutes =
      includeCut && isSilkSwatchNeedingSubstitute(item)
        ? await resolveSilkSubstitutes([item])
        : new Map<string, SubstituteResult>();
    const expanded = expandSilkSwatchForPrint(item, substitutes);
    const itemsParam = encodeURIComponent(JSON.stringify(expanded));
    const url = `/print-label-both?orderName=${encodeURIComponent(item.orderName)}&customerName=${encodeURIComponent(item.customerName || "")}&items=${itemsParam}&includeBin=${includeBin}&includeCut=${includeCut}`;

    if (!skipWindow) {
      window.open(url, "_blank");
    }

    const itemsNow = getFilteredItems();
    const currentIndex = itemsNow.findIndex(
      (i) => i.lineItemId === item.lineItemId,
    );
    // Within-group auto-advance (option B): after a cut, KEEP CUTTING THE SAME FABRIC —
    // move to the next uncut item of this SKU *after* the current one, wrapping back to the
    // top of the group, until the whole group is cut; only THEN fall through to the next
    // line in the list. This stops the cursor from jumping to a different SKU group and
    // leaving a fabric half-cut. `pickedItems` is stale for the just-cut line, so exclude
    // it explicitly. Swatches (bundled) don't participate.
    let nextItem: CutListItem | undefined;
    if (item.sku && item.sku !== VIRTUAL_SKU && !isSwatch(item)) {
      const groupItems = itemsNow.filter(
        (g) => g.sku === item.sku && !isSwatch(g),
      );
      const curInGroup = groupItems.findIndex(
        (g) => g.lineItemId === item.lineItemId,
      );
      if (curInGroup >= 0) {
        for (let k = 1; k <= groupItems.length; k++) {
          const cand = groupItems[(curInGroup + k) % groupItems.length];
          if (
            cand.lineItemId !== item.lineItemId &&
            !pickedItems.has(cand.lineItemId)
          ) {
            nextItem = cand;
            break;
          }
        }
      }
    }
    if (!nextItem) nextItem = itemsNow[currentIndex + 1];
    if (nextItem) {
      const markReadyToPrint = !!(
        nextItem.sku &&
        nextItem.sku === item.sku &&
        nextItem.sku !== VIRTUAL_SKU &&
        !isSwatch(nextItem)
      );
      if (pickedCount === totalCount) {
        // Final cut of the order → "Order Complete" is showing. Hold the move until it's
        // acknowledged (see acknowledgeCompletion), so the next line's note doesn't jump
        // the queue.
        setPendingAdvance({ lineItemId: nextItem.lineItemId, markReadyToPrint });
      } else {
        setActiveLineId(nextItem.lineItemId);
        if (markReadyToPrint) {
          setReadyToPrint((prev) => new Set(prev).add(nextItem.lineItemId));
        }
      }
    }
  };

  const reprintLabel = async (item: CutListItem, mode: "bin" | "cut") => {
    const includeCut = mode === "cut";
    const substitutes =
      includeCut && isSilkSwatchNeedingSubstitute(item)
        ? await resolveSilkSubstitutes([item])
        : new Map<string, SubstituteResult>();
    const expanded = expandSilkSwatchForPrint(item, substitutes);
    const itemsParam = encodeURIComponent(JSON.stringify(expanded));
    const url = `/print-label-both?orderName=${encodeURIComponent(item.orderName)}&customerName=${encodeURIComponent(item.customerName || "")}&items=${itemsParam}&includeBin=${mode === "bin" ? "true" : "false"}&includeCut=${includeCut ? "true" : "false"}`;
    window.open(url, "_blank");
  };

  // "Reprint last cut" — the most recent cut for this cutter (from the DB, via the loader),
  // matched back to a currently-loaded item so we have the full details to reprint. Reprints
  // BOTH labels (bin + product) in one window. Refreshes whenever the app revalidates (incl.
  // when focus returns after a print window closes), so a frozen print is one click to redo.
  const lastCut = data.lastCut;
  const lastCutItem: CutListItem | null =
    (lastCut &&
      (pickedTodayItems.find((i) => i.lineItemId === lastCut.lineItemId) ||
        cutListItems.find((i) => i.lineItemId === lastCut.lineItemId))) ||
    null;

  const reprintLastCut = async () => {
    if (!lastCutItem) return;
    const item = lastCutItem;
    const substitutes = isSilkSwatchNeedingSubstitute(item)
      ? await resolveSilkSubstitutes([item])
      : new Map<string, SubstituteResult>();
    const expanded = expandSilkSwatchForPrint(item, substitutes);
    const itemsParam = encodeURIComponent(JSON.stringify(expanded));
    const url = `/print-label-both?orderName=${encodeURIComponent(item.orderName)}&customerName=${encodeURIComponent(item.customerName || "")}&items=${itemsParam}&includeBin=true&includeCut=true`;
    window.open(url, "_blank");
  };

  const moveItemsToCutList = (items: CutListItem[]) => {
    if (items.length === 0) return;
    const orderId = items[0].orderId;
    const orderTags = items[0].orderTags;
    const movingIds = new Set(items.map((i) => i.lineItemId));

    const tagsToRemove: string[] = [];
    for (const it of items) {
      const numericId = it.lineItemId.split("/").pop() || it.lineItemId;
      const readyToShipExact = `ready-to-ship:${numericId}`.toLowerCase();
      const cutByPrefix = `cut-by:${numericId}_`.toLowerCase();
      const skippedExact = `skipped:${numericId}`.toLowerCase();
      for (const tag of orderTags) {
        const lower = tag.toLowerCase();
        if (isPickedLineTagFor(tag, numericId)) {
          tagsToRemove.push(tag);
        }
        if (lower === readyToShipExact) {
          tagsToRemove.push(tag);
        }
        if (lower.startsWith(cutByPrefix)) {
          tagsToRemove.push(tag);
        }
        if (lower === skippedExact) {
          tagsToRemove.push(tag);
        }
      }
    }

    const allOrderItems = new Map<string, CutListItem>();
    for (const i of [...cutListItems, ...pickedTodayItems]) {
      if (i.orderId === orderId) {
        allOrderItems.set(i.lineItemId, i);
      }
    }
    const remainingPickedCount = Array.from(allOrderItems.values())
      .filter((i) => !movingIds.has(i.lineItemId))
      .filter((i) => pickedItems.has(i.lineItemId)).length;

    const tagsToAdd: string[] = [];
    if (remainingPickedCount === 0) {
      if (orderTags.some((t) => t.toLowerCase() === "partially picked")) {
        tagsToRemove.push("partially picked");
      }
      if (orderTags.some((t) => t.toLowerCase() === "picked")) {
        tagsToRemove.push("picked");
      }
      if (orderTags.some((t) => t.toLowerCase() === "printed")) {
        tagsToRemove.push("printed");
      }
    } else if (orderTags.some((t) => t.toLowerCase() === "picked")) {
      tagsToRemove.push("picked");
      if (!orderTags.some((t) => t.toLowerCase() === "partially picked")) {
        tagsToAdd.push("partially picked");
      }
    }

    const dedupedRemove = Array.from(new Set(tagsToRemove));
    submitTagsUpdate(orderId, dedupedRemove, tagsToAdd);

    setPickedItems((prev) => {
      const next = new Set(prev);
      items.forEach((it) => next.delete(it.lineItemId));
      return next;
    });
    setPrintedLines((prev) => {
      const next = new Set(prev);
      items.forEach((it) => next.delete(it.lineItemId));
      return next;
    });
    setReadyToPrint((prev) => {
      const next = new Set(prev);
      items.forEach((it) => next.delete(it.lineItemId));
      return next;
    });

    const removeSet = new Set(dedupedRemove);
    setCutListItems((prev) =>
      prev.map((i) =>
        i.orderId === orderId
          ? {
              ...i,
              orderTags: Array.from(
                new Set([
                  ...i.orderTags.filter((t) => !removeSet.has(t)),
                  ...tagsToAdd,
                ]),
              ),
            }
          : i,
      ),
    );
    setPickedTodayItems((prev) =>
      prev.map((i) =>
        i.orderId === orderId
          ? {
              ...i,
              orderTags: Array.from(
                new Set([
                  ...i.orderTags.filter((t) => !removeSet.has(t)),
                  ...tagsToAdd,
                ]),
              ),
            }
          : i,
      ),
    );
  };

  const openReadyToShipModal = (orderId: string) => {
    setReadyToShipModalOrderId(orderId);
    setReadyToShipSelections(new Set());
  };

  const toggleReadyToShipSelection = (lineItemId: string) => {
    setReadyToShipSelections((prev) => {
      const next = new Set(prev);
      if (next.has(lineItemId)) next.delete(lineItemId);
      else next.add(lineItemId);
      return next;
    });
  };

  const confirmReadyToShip = () => {
    if (!readyToShipModalOrderId) return;
    const selectedIds = Array.from(readyToShipSelections);
    if (selectedIds.length === 0) {
      setReadyToShipModalOrderId(null);
      return;
    }

    const newTags = selectedIds.map((id) => {
      const numericId = id.split("/").pop() || id;
      return `ready-to-ship:${numericId}`;
    });

    submitTagsAdd(readyToShipModalOrderId, newTags);

    setCutListItems((prev) =>
      prev.map((i) =>
        i.orderId === readyToShipModalOrderId
          ? {
              ...i,
              orderTags: Array.from(new Set([...i.orderTags, ...newTags])),
            }
          : i,
      ),
    );

    setPickedTodayItems((prev) =>
      prev.map((i) =>
        i.orderId === readyToShipModalOrderId
          ? {
              ...i,
              orderTags: Array.from(new Set([...i.orderTags, ...newTags])),
            }
          : i,
      ),
    );

    setReadyToShipModalOrderId(null);
    setReadyToShipSelections(new Set());
  };

  const reprintSwatchBundle = async (swatches: CutListItem[]) => {
    if (swatches.length === 0) return;
    const orderName = swatches[0].orderName;
    const substitutes = await resolveSilkSubstitutes(swatches);
    const expanded = swatches.flatMap((s) =>
      expandSilkSwatchForPrint(s, substitutes),
    );
    const itemsParam = encodeURIComponent(JSON.stringify(expanded));
    window.open(
      `/print-label-both?orderName=${encodeURIComponent(orderName)}&customerName=${encodeURIComponent(swatches[0].customerName || "")}&items=${itemsParam}&includeBin=true&includeCut=true`,
      "_blank",
    );
  };

  const printSwatchBundle = async (
    swatches: CutListItem[],
    options?: { fromHistory?: boolean },
  ) => {
    if (swatches.length === 0) return;
    const first = swatches[0];
    const orderId = first.orderId;
    const orderName = first.orderName;

    if (!options?.fromHistory) {
      pushAction({
        id: `${Date.now()}-${first.lineItemId}`,
        type: "printBundle",
        description: `Print Bundle — ${orderName} (${swatches.length} swatches)`,
        lineItemIds: swatches.map((s) => s.lineItemId),
        orderId,
        includeBin: true,
      });
    }

    // Record the cut synchronously BEFORE any await (see note in openPrint) —
    // substitutes/print happen afterward.
    const orderItemsInList = cutListItems.filter((i) => i.orderId === orderId);
    const swatchIds = new Set(swatches.map((s) => s.lineItemId));
    const pickedAfter = new Set(pickedItems);
    swatches.forEach((s) => pickedAfter.add(s.lineItemId));
    const pickedCount = orderItemsInList.filter((i) =>
      pickedAfter.has(i.lineItemId),
    ).length;
    const totalCount = orderItemsInList.filter(
      (i) => i.sku !== VIRTUAL_SKU,
    ).length;
    const timestamp = formatEasternTagTimestamp();
    const swatchLineTags = swatches.map((s) => {
      const numericId = s.lineItemId.split("/").pop() || s.lineItemId;
      return pickedLineTag(numericId, s.sku);
    });
    // Keep cut-by under Shopify's 40-char tag limit: "cut-by:" + 14-digit id + "_"
    // already uses 22 chars, leaving ~18 for the name.
    const cutByName = (employeeName || "Unknown")
      .replace(/,/g, "")
      .trim()
      .slice(0, 16);
    const cutByTags = swatches.map((s) => {
      const numericId = s.lineItemId.split("/").pop() || s.lineItemId;
      return `cut-by:${numericId}_${cutByName}`;
    });
    const hadPartialTag = first.orderTags.some(
      (t) => t.toLowerCase() === "partially picked",
    );

    if (pickedCount === totalCount) {
      const tagsToAdd = ["picked", timestamp, ...swatchLineTags, ...cutByTags];
      submitTagsUpdate(orderId, ["partially picked"], tagsToAdd);
      setCutListItems((prev) =>
        prev.map((i) =>
          i.orderId === orderId
            ? {
                ...i,
                orderTags: Array.from(
                  new Set([
                    ...i.orderTags.filter((tag) => tag !== "partially picked"),
                    ...tagsToAdd,
                  ]),
                ),
              }
            : i,
        ),
      );
      upsertOrderInPickedToday(orderId, tagsToAdd, ["partially picked"]);
      setCompletionMessage(
        `Order ${orderName} is complete. All items cut.`,
      );
    } else if (!hadPartialTag) {
      const tagsToAdd = [
        "partially picked",
        timestamp,
        ...swatchLineTags,
        ...cutByTags,
      ];
      submitTagsAdd(orderId, tagsToAdd);
      setCutListItems((prev) =>
        prev.map((i) =>
          i.orderId === orderId
            ? {
                ...i,
                orderTags: Array.from(new Set([...i.orderTags, ...tagsToAdd])),
              }
            : i,
        ),
      );
      upsertOrderInPickedToday(orderId, tagsToAdd);
    } else {
      const tagsToAdd = [...swatchLineTags, ...cutByTags];
      submitTagsAdd(orderId, tagsToAdd);
      setCutListItems((prev) =>
        prev.map((i) =>
          i.orderId === orderId
            ? {
                ...i,
                orderTags: Array.from(new Set([...i.orderTags, ...tagsToAdd])),
              }
            : i,
        ),
      );
      upsertOrderInPickedToday(orderId, tagsToAdd);
    }

    setPickedItems((prev) => {
      const next = new Set(prev);
      swatches.forEach((s) => next.add(s.lineItemId));
      return next;
    });
    setPrintedLines((prev) => {
      const next = new Set(prev);
      swatches.forEach((s) => next.add(s.lineItemId));
      return next;
    });
    setReadyToPrint((prev) => {
      const next = new Set(prev);
      swatches.forEach((s) => next.delete(s.lineItemId));
      return next;
    });

    submitLogCut(
      swatches.map((s) => ({
        orderId: s.orderId,
        orderName: s.orderName,
        lineItemId: s.lineItemId,
        sku: s.sku || null,
      })),
    );

    const substitutes = await resolveSilkSubstitutes(swatches);
    const expanded = swatches.flatMap((s) =>
      expandSilkSwatchForPrint(s, substitutes),
    );
    const itemsParam = encodeURIComponent(JSON.stringify(expanded));
    const url = `/print-label-both?orderName=${encodeURIComponent(orderName)}&customerName=${encodeURIComponent(swatches[0].customerName || "")}&items=${itemsParam}&includeBin=true&includeCut=true`;
    window.open(url, "_blank");

    const itemsNow = getFilteredItems();
    const lastSwatchIdx = itemsNow.reduce<number>((maxIdx, it, idx) => {
      return swatchIds.has(it.lineItemId) ? Math.max(maxIdx, idx) : maxIdx;
    }, -1);
    const nextItem = itemsNow[lastSwatchIdx + 1];
    if (nextItem) {
      if (pickedCount === totalCount) {
        // Final cut → defer the move until "Order Complete" is acknowledged (same reason
        // as openPrint). Swatch bundles have no same-SKU pre-print, so markReadyToPrint=false.
        setPendingAdvance({
          lineItemId: nextItem.lineItemId,
          markReadyToPrint: false,
        });
      } else {
        setActiveLineId(nextItem.lineItemId);
      }
    }
  };

  // Dismiss the "Order Complete" modal, THEN perform any deferred move to the next line —
  // so the next line's note/inventory alert only appears after the completion is
  // acknowledged. Idempotent (safe if onHide + button both fire): pendingAdvance is
  // cleared on the first call.
  const acknowledgeCompletion = () => {
    if (pendingAdvance) {
      setActiveLineId(pendingAdvance.lineItemId);
      if (pendingAdvance.markReadyToPrint) {
        setReadyToPrint((prev) =>
          new Set(prev).add(pendingAdvance.lineItemId),
        );
      }
      setPendingAdvance(null);
    }
    setCompletionMessage(null);
  };

  const stats = getSummaryStats();
  const filteredItems = getFilteredItems();

  if (error) {
    return (
      <s-page heading="Fulfillment Cut List" inlineSize="large">
        <s-banner tone="critical">
          <s-text>{error}</s-text>
        </s-banner>
      </s-page>
    );
  }

  return (
    <s-page heading="Fulfillment Cut List" inlineSize="large">
      {/* Sticky on desktop/tablet. On phones the header (2-column cards) is taller
          than the screen, and a sticky element taller than the viewport can never
          scroll its lower part into view — so below 520px it scrolls with the page. */}
      <style>{`
        .cutlist-sticky-header {
          position: sticky;
          top: 0;
          z-index: 10;
          background: #fff;
          padding-bottom: 0.5rem;
        }
        @media (max-width: 520px) {
          .cutlist-sticky-header { position: static; }
        }
      `}</style>
      <div ref={stickyHeaderRef} className="cutlist-sticky-header">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "0.5rem",
          padding: "0.25rem 0",
        }}
      >
        <s-text color="subdued">
          {[
            filtersCollapsed
              ? `Filter: ${FILTER_LABELS[currentFilter] ?? currentFilter}`
              : "",
            searchRowCollapsed && searchQuery ? `Search: "${searchQuery}"` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </s-text>
        <s-stack direction="inline" gap="small">
          <s-button variant="tertiary" onClick={toggleFiltersCollapsed}>
            {filtersCollapsed ? "▼ Show filters" : "▲ Hide filters"}
          </s-button>
          <s-button variant="tertiary" onClick={toggleSearchRowCollapsed}>
            {searchRowCollapsed
              ? "▼ Show search & last cut"
              : "▲ Hide search & last cut"}
          </s-button>
        </s-stack>
      </div>
      <div style={{ display: filtersCollapsed ? "none" : "block" }}>
      <s-section>
        {/* Responsive card grid: 7 columns on desktop (unchanged), 4 on tablets /
            narrow windows, 2 on phones so every card label stays legible. A media
            query needs a stylesheet, hence the <style> tag (inline styles can't). */}
        <style>{`
          .cutlist-cards {
            display: grid;
            grid-template-columns: repeat(7, minmax(0, 1fr));
            gap: 0.75rem;
          }
          @media (max-width: 900px) {
            .cutlist-cards { grid-template-columns: repeat(4, minmax(0, 1fr)); }
          }
          @media (max-width: 520px) {
            .cutlist-cards {
              grid-template-columns: repeat(2, minmax(0, 1fr));
              gap: 0.5rem;
            }
          }
        `}</style>
        <div className="cutlist-cards">
          <s-box
            padding="base"
            background={currentFilter === "rush" ? "subdued" : "base"}
            borderWidth="base"
            borderColor="base"
            borderRadius="base"
          >
            <s-clickable onClick={() => setCurrentFilter("rush")}>
              <s-stack gap="small">
                <s-text color="subdued">Rush Orders</s-text>
                <s-text type="strong" tone="critical">
                  {stats.rushOrders}
                </s-text>
              </s-stack>
            </s-clickable>
          </s-box>

          <s-box
            padding="base"
            background={currentFilter === "all" ? "subdued" : "base"}
            borderWidth="base"
            borderColor="base"
            borderRadius="base"
          >
            <s-clickable onClick={() => setCurrentFilter("all")}>
              <s-stack gap="small">
                <s-text color="subdued">Total Orders to Pick</s-text>
                <s-text type="strong">{stats.totalOrders}</s-text>
              </s-stack>
            </s-clickable>
          </s-box>

          <s-box
            padding="base"
            background={currentFilter === "all" ? "subdued" : "base"}
            borderWidth="base"
            borderColor="base"
            borderRadius="base"
          >
            <s-clickable onClick={() => setCurrentFilter("all")}>
              <s-stack gap="small">
                <s-text color="subdued">Total Cuts to Pick</s-text>
                <s-text type="strong">{stats.totalCuts}</s-text>
              </s-stack>
            </s-clickable>
          </s-box>

          <s-box
            padding="base"
            background={currentFilter === "rollEnds" ? "subdued" : "base"}
            borderWidth="base"
            borderColor="base"
            borderRadius="base"
          >
            <s-clickable onClick={() => setCurrentFilter("rollEnds")}>
              <s-stack gap="small">
                <s-text color="subdued">Roll Ends Only Orders</s-text>
                <s-text type="strong">{stats.rollEndsOnly}</s-text>
              </s-stack>
            </s-clickable>
          </s-box>

          <s-box
            padding="base"
            background={currentFilter === "swatches" ? "subdued" : "base"}
            borderWidth="base"
            borderColor="base"
            borderRadius="base"
          >
            <s-clickable onClick={() => setCurrentFilter("swatches")}>
              <s-stack gap="small">
                <s-text color="subdued">Swatches Only Orders</s-text>
                <s-text type="strong">{stats.swatchesOnly}</s-text>
              </s-stack>
            </s-clickable>
          </s-box>

          <s-box
            padding="base"
            background={currentFilter === "totalSwatches" ? "subdued" : "base"}
            borderWidth="base"
            borderColor="base"
            borderRadius="base"
          >
            <s-clickable onClick={() => setCurrentFilter("totalSwatches")}>
              <s-stack gap="small">
                <s-text color="subdued">Total Swatches to Pick</s-text>
                <s-text type="strong">{stats.totalSwatches}</s-text>
              </s-stack>
            </s-clickable>
          </s-box>

          <s-box
  padding="base"
  background={currentFilter === "multiple" ? "subdued" : "base"}
  borderWidth="base"
  borderColor="base"
  borderRadius="base"
>
  <s-clickable onClick={() => setCurrentFilter("multiple")}>
    <s-stack gap="small">
      <s-text color="subdued">Customers with Multiple Orders</s-text>
      <s-text type="strong">{stats.multipleOrderCustomers}</s-text>
    </s-stack>
  </s-clickable>
</s-box>

          <s-box
            padding="base"
            background={currentFilter === "localPickup" ? "subdued" : "base"}
            borderWidth="base"
            borderColor="base"
            borderRadius="base"
          >
            <s-clickable onClick={() => setCurrentFilter("localPickup")}>
              <s-stack gap="small">
                <s-text color="subdued">Local Pickup Orders</s-text>
                <s-text type="strong" tone="success">
                  {stats.localPickup}
                </s-text>
              </s-stack>
            </s-clickable>
          </s-box>

          <s-box
  padding="base"
  background={currentFilter === "hold" ? "subdued" : "base"}
  borderWidth="base"
  borderColor="base"
  borderRadius="base"
>
  <s-clickable onClick={() => setCurrentFilter("hold")}>
    <s-stack gap="small">
      <s-text color="subdued">Fulfillment Hold</s-text>
      <s-text type="strong" tone="critical">
        {stats.hold}
      </s-text>
    </s-stack>
  </s-clickable>
</s-box>

          <s-box
  padding="base"
  background={currentFilter === "readyToShip" ? "subdued" : "base"}
  borderWidth="base"
  borderColor="base"
  borderRadius="base"
>
  <s-clickable onClick={() => setCurrentFilter("readyToShip")}>
    <s-stack gap="small">
      <s-text color="subdued">Ready to Ship</s-text>
      <s-text type="strong" tone="success">{stats.readyToShip}</s-text>
    </s-stack>
  </s-clickable>
</s-box>

          <s-box
            padding="base"
            background={currentFilter === "pickedToday" ? "subdued" : "base"}
            borderWidth="base"
            borderColor="base"
            borderRadius="base"
          >
            <s-clickable onClick={() => setCurrentFilter("pickedToday")}>
              <s-stack gap="small">
                <s-text color="subdued">Orders Cut Log</s-text>
                <s-text type="strong">{stats.ordersCutLog}</s-text>
              </s-stack>
            </s-clickable>
          </s-box>

          <s-box
            padding="base"
            background={currentFilter === "pickedToday" ? "subdued" : "base"}
            borderWidth="base"
            borderColor="base"
            borderRadius="base"
          >
            <s-clickable onClick={() => setCurrentFilter("pickedToday")}>
              <s-stack gap="small">
                <s-text color="subdued">Items Cut Log</s-text>
                <s-text type="strong">{stats.itemsCutLog}</s-text>
              </s-stack>
            </s-clickable>
          </s-box>

          <s-box
            padding="base"
            background="base"
            borderWidth="base"
            borderColor="base"
            borderRadius="base"
          >
            <s-stack gap="small">
              <s-text color="subdued">Last updated</s-text>
              <s-text type="strong">{secondsSinceUpdate} seconds ago</s-text>
            </s-stack>
          </s-box>

          <s-box
            padding="base"
            background="base"
            borderWidth="base"
            borderColor="base"
            borderRadius="base"
          >
            <s-stack gap="small">
              <s-stack gap="small" direction="inline">
                <s-button
                  variant="tertiary"
                  disabled={undoStack.length === 0}
                  onClick={undoLastAction}
                >
                  ↶ Undo
                </s-button>
                <s-button
                  variant="tertiary"
                  disabled={redoStack.length === 0}
                  onClick={redoLastAction}
                >
                  Redo ↷
                </s-button>
              </s-stack>
              <s-text color="subdued">
                {undoStack.length > 0
                  ? `Last: ${undoStack[undoStack.length - 1].description}`
                  : "No recent action"}
              </s-text>
            </s-stack>
          </s-box>
        </div>
      </s-section>
      </div>
      <div style={{ display: searchRowCollapsed ? "none" : "block" }}>
      <s-section padding="none">
        <s-stack direction="inline" gap="base" alignItems="center">
          <div style={{ minWidth: "260px" }}>
            <s-text-field
              label="Search list"
              labelAccessibilityVisibility="exclusive"
              placeholder="🔍 Search this list…"
              value={searchQuery}
              onInput={(e: any) => setSearchQuery(e.currentTarget.value)}
              onKeyDown={(e: any) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepSearchMatch(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                  setSearchQuery("");
                }
              }}
            />
          </div>
          <s-text color="subdued">
            {searchQuery
              ? searchMatchCount > 0
                ? `${searchCurrentMatch} / ${searchMatchCount}`
                : "No matches"
              : ""}
          </s-text>
          <s-button
            variant="tertiary"
            disabled={searchMatchCount === 0}
            onClick={() => stepSearchMatch(-1)}
          >
            ↑ Prev
          </s-button>
          <s-button
            variant="tertiary"
            disabled={searchMatchCount === 0}
            onClick={() => stepSearchMatch(1)}
          >
            ↓ Next
          </s-button>
          <s-button
            variant="tertiary"
            disabled={!searchQuery}
            onClick={() => setSearchQuery("")}
          >
            Clear
          </s-button>

          {lastCut && (
            <>
              <div style={{ flex: "1 1 auto" }} />
              <s-box
                padding="small-200"
                background="subdued"
                borderWidth="base"
                borderColor="base"
                borderRadius="base"
              >
                <s-stack direction="inline" gap="small" alignItems="center">
                  <s-badge tone="info">Last cut</s-badge>
                  <s-text type="strong">{lastCut.orderName || "—"}</s-text>
                  {lastCutItem?.productTitle && (
                    <div
                      style={{
                        maxWidth: "240px",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      <s-text color="subdued">{lastCutItem.productTitle}</s-text>
                    </div>
                  )}
                  {lastCut.sku && (
                    <s-text color="subdued">SKU: {lastCut.sku}</s-text>
                  )}
                  <s-button
                    variant="primary"
                    disabled={!lastCutItem}
                    onClick={reprintLastCut}
                  >
                    Reprint
                  </s-button>
                </s-stack>
              </s-box>
            </>
          )}
        </s-stack>
      </s-section>
      </div>
      {newRushAlerts.length > 0 && (
        <s-section>
          <s-stack gap="small">
            {newRushAlerts.map((alert) => (
              <s-banner key={alert.orderId} tone="critical">
                <s-stack gap="base" direction="inline">
                  <s-text type="strong">
                    🚨 New rush order: {alert.orderName}
                    {alert.itemCount > 1
                      ? ` — ${alert.itemCount} items`
                      : alert.skus[0]
                        ? ` — ${alert.skus[0]}`
                        : ""}
                  </s-text>
                  <s-button
                    variant="primary"
                    onClick={() => {
                      setCurrentFilter("rush");
                      setNewRushAlerts((prev) =>
                        prev.filter((a) => a.orderId !== alert.orderId),
                      );
                    }}
                  >
                    Jump to rush
                  </s-button>
                  <s-button
                    variant="tertiary"
                    onClick={() =>
                      setNewRushAlerts((prev) =>
                        prev.filter((a) => a.orderId !== alert.orderId),
                      )
                    }
                  >
                    Dismiss
                  </s-button>
                </s-stack>
              </s-banner>
            ))}
          </s-stack>
        </s-section>
      )}
      </div>

      {(currentFilter === "pickedToday" ||
        currentFilter === "rush" ||
        currentFilter === "readyToShip" ||
        currentFilter === "localPickup") && (
        <s-section>
          <s-button variant="secondary" onClick={() => setCurrentFilter("all")}>
            Back to Cut List
          </s-button>
        </s-section>
      )}

      <s-section padding="none">
        <s-table
          ref={searchContainerRef}
          paginate={false}
          loading={loading}
          hasNextPage={false}
          hasPreviousPage={false}
        >
          <s-table-header-row>
            <s-table-header listSlot="labeled"></s-table-header>
            <s-table-header listSlot="labeled">Order Time</s-table-header>
            <s-table-header listSlot="labeled">Customer Name</s-table-header>
            <s-table-header listSlot="primary">Order Number</s-table-header>
            <s-table-header listSlot="labeled">Product Title</s-table-header>
            <s-table-header listSlot="labeled">Quantity</s-table-header>
            <s-table-header listSlot="labeled">Image</s-table-header>
            <s-table-header listSlot="labeled">Product SKU</s-table-header>
            <s-table-header listSlot="labeled">Bin Number</s-table-header>
            <s-table-header listSlot="labeled">
              {currentFilter === "pickedToday" || currentFilter === "readyToShip"
                ? "Picked By"
                : "Actions"}
            </s-table-header>
            <s-table-header listSlot="labeled">Order Tags</s-table-header>
            <s-table-header listSlot="labeled"></s-table-header>
          </s-table-header-row>

          <s-table-body>
            {/* Rows render in the browser only (after mount), never in the server HTML.
                The server can't see browser-only state (the SKU position-lock in
                localStorage, the station's time zone for order times), so server-rendered
                rows never matched → React threw away the whole page and rebuilt it
                (errors #418/#425/#423), freezing the screen on every load. */}
            {hasMounted && (filteredItems.length === 0 && !loading ? (
              <s-table-row>
                <s-table-cell>
                  <s-text color="subdued">
                    {currentFilter === "pickedToday"
                      ? "No cut items in log"
                      : currentFilter === "readyToShip"
                        ? "No orders ready to ship"
                        : "No orders to pick"}
                  </s-text>
                </s-table-cell>
              </s-table-row>
            ) : (
              filteredItems.map((item, index) => {
                const isSwatchItem = isSwatch(item);
                const firstSwatchIdxForOrder = isSwatchItem
                  ? filteredItems.findIndex(
                      (i) => i.orderId === item.orderId && isSwatch(i),
                    )
                  : -1;
                if (isSwatchItem && firstSwatchIdxForOrder !== index) {
                  return null;
                }
                const swatchesForOrder = isSwatchItem
                  ? filteredItems.filter(
                      (i) => i.orderId === item.orderId && isSwatch(i),
                    )
                  : [];
                const isBundleRow = isSwatchItem && swatchesForOrder.length > 0;

                const itemKey = `${item.lineItemId}`;
                const orderIdNum = item.orderId.split("/").pop();
                const customerIdNum = item.customerId?.split("/").pop();
                const productIdNum = item.productId.split("/").pop();
                const isActive = activeLineId === item.lineItemId;
                const isRush = isRushOrder(item.orderTags);
                const isLocalPickup = item.orderTags.some(
                  (t) => t.toLowerCase() === "local pickup",
                );
                const isMultipleOrders = item.orderTags.some(
                  (t) => t.toLowerCase() === "multiple orders"
                );
                const alreadyPrinted = item.orderTags.some(
                  (t) => t.toLowerCase() === "printed",
                );
                const isFinalCut =
                  (remainingByOrder.get(item.orderId) || 0) === 1 &&
                  !pickedItems.has(item.lineItemId);
                const isInProgress =
                  readyToPrint.has(item.lineItemId) &&
                  !pickedItems.has(item.lineItemId);

                const prevItem = filteredItems[index - 1];
const isNewCustomerGroup =
  index === 0 || prevItem?.customerId !== item.customerId;

const customerGroupIndex = filteredItems
  .slice(0, index + 1)
  .reduce((count, currentItem, currentIndex, arr) => {
    if (
      currentIndex === 0 ||
      arr[currentIndex - 1].customerId !== currentItem.customerId
    ) {
      return count + 1;
    }
    return count;
  }, 0);

const orderGroupIndex = filteredItems
  .slice(0, index + 1)
  .reduce((count, currentItem, currentIndex, arr) => {
    if (
      currentIndex === 0 ||
      arr[currentIndex - 1].orderId !== currentItem.orderId
    ) {
      return count + 1;
    }
    return count;
  }, 0);

const multipleGroupBackground =
  currentFilter === "multiple"
    ? customerGroupIndex % 2 === 0
      ? "subdued"
      : "base"
    : currentFilter === "readyToShip" || currentFilter === "pickedToday"
      ? orderGroupIndex % 2 === 0
        ? "strong"
        : "base"
      : "transparent";

const showOrderGroupBorder =
  (currentFilter === "readyToShip" || currentFilter === "pickedToday") &&
  index > 0 &&
  filteredItems[index - 1]?.orderId !== item.orderId;

const isHeldRow = skippedItems.has(item.lineItemId);
const prevWasHeld =
  index > 0 &&
  skippedItems.has(filteredItems[index - 1]?.lineItemId ?? "");
const isFirstWorkingRow = !isHeldRow && prevWasHeld;

const cellStyle = {
  background: isActive ? "strong" : multipleGroupBackground,
  borderTop: isFirstWorkingRow
    ? "6px solid #d97706"
    : showOrderGroupBorder
    ? "4px solid #1f1f1f"
    : undefined,
};

                return (
                  <s-table-row
  key={itemKey}
  style={cellStyle}
  data-rush-order-id={
    newRushAlerts.some((a) => a.orderId === item.orderId)
      ? item.orderId.split("/").pop()
      : undefined
  }
>
<s-table-cell
  style={cellStyle}
>
                      <s-stack gap="small">
                        {isHeldRow && (
                          <s-badge tone="warning">Held</s-badge>
                        )}
                        {isActive && <s-badge tone="success">✓</s-badge>}
                      </s-stack>
                    </s-table-cell>

                    <s-table-cell
  style={cellStyle}
>
                      <s-box
                        padding="small"
                        background={isActive ? "strong" : multipleGroupBackground}
                        borderRadius="small"
                      >
                        <s-clickable onClick={() => setActiveLineId(item.lineItemId)}>
                          <s-text>{formatTimestamp(item.orderCreatedAt)}</s-text>
                        </s-clickable>
                      </s-box>
                    </s-table-cell>

                    <s-table-cell
  style={cellStyle}
>
<s-box
  padding="small"
  background={isActive ? "strong" : multipleGroupBackground}
  borderRadius="small"
  borderBlockStartWidth={
    currentFilter === "multiple" && isNewCustomerGroup ? "base" : "none"
  }
  borderColor="base"
>
                        <s-clickable onClick={() => setActiveLineId(item.lineItemId)}>
                          {item.customerId ? (
                            <s-link href={adminUrl("customers", customerIdNum)} target="_blank">
                              {item.customerName}
                            </s-link>
                          ) : (
                            <s-text>{item.customerName}</s-text>
                          )}
                        </s-clickable>
                      </s-box>
                    </s-table-cell>

                    <s-table-cell
  style={cellStyle}
>
                      <s-stack gap="small">
                      <s-clickable onClick={() => setActiveLineId(item.lineItemId)}>
                      <s-stack gap="small" direction="inline">
  {isRush && <s-badge tone="critical">RUSH</s-badge>}
  {isLocalPickup && <s-badge tone="success">LOCAL PICKUP</s-badge>}
  {isMultipleOrders && <s-badge tone="info">MULTIPLE ORDERS</s-badge>}
  {item.hasHold && <s-badge tone="critical">FULFILLMENT HOLD</s-badge>}
  {isFinalCut && (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: "2px 8px",
        backgroundColor: "#7C3AED",
        color: "#FFFFFF",
        fontSize: "0.75rem",
        fontWeight: 600,
        borderRadius: "8px",
        lineHeight: 1.4,
        letterSpacing: "0.02em",
      }}
    >
      FINAL CUT
    </span>
  )}
  {isInProgress && <s-badge tone="warning">IN PROGRESS</s-badge>}
  {item.orderNote && (
    <s-clickable
      onClick={() =>
        setNoteModalContent({
          orderName: item.orderName,
          note: item.orderNote!,
          inventoryWarning: false,
        })
      }
    >
      <s-badge tone="caution">📝 NOTE</s-badge>
    </s-clickable>
  )}
  {hasInventoryWarning(item) && (
    // Passive indicator — no modal. The badge alone is the inventory alert.
    <s-badge tone="critical">⚠️ CHECK INVENTORY</s-badge>
  )}
  <s-link href={adminUrl("orders", orderIdNum)} target="_blank">
    {item.orderName}
  </s-link>
</s-stack>
                      </s-clickable>
                      <s-clickable onClick={() => handleProductCountClick(item)}>
                        <s-badge>
                          {item.allLineItems.filter((li) => li.sku !== VIRTUAL_SKU).length} items
                        </s-badge>
                      </s-clickable>
                      </s-stack>
                    </s-table-cell>

<s-table-cell
  style={cellStyle}
>
                      <s-box
                        padding="small"
                        background={isActive ? "strong" : multipleGroupBackground}
                        borderRadius="small"
                      >
                        <s-clickable onClick={() => setActiveLineId(item.lineItemId)}>
                          {isBundleRow ? (
                            <s-text color="subdued">—</s-text>
                          ) : (
                            <s-link href={adminUrl("products", productIdNum)} target="_blank">
                              {item.productTitle}
                            </s-link>
                          )}
                        </s-clickable>
                      </s-box>
                    </s-table-cell>

                    <s-table-cell
  style={cellStyle}
>
                      <s-box
                        padding="small"
                        background={isActive ? "strong" : multipleGroupBackground}
                        borderRadius="small"
                      >
                        <s-clickable onClick={() => setActiveLineId(item.lineItemId)}>
                          {isBundleRow ? (
                            <s-text>
                              {swatchesForOrder.reduce(
                                (sum, s) => sum + Math.max(1, s.quantity),
                                0,
                              )}{" "}
                              swatches
                            </s-text>
                          ) : !isByTheYard(item.variantTitle) &&
                          item.quantity > 1 ? (
                            <s-badge tone="critical">⚠️ {item.quantity} units</s-badge>
                          ) : (
                            formatQuantity(item.quantity, item.variantTitle)
                          )}
                        </s-clickable>
                      </s-box>
                    </s-table-cell>

                    <s-table-cell
  style={cellStyle}
>
                      {item.productImage ? (
                        <s-clickable
                          onClick={() =>
                            setPreviewImage({
                              url: item.productImage!,
                              alt: item.productImageAlt || item.productTitle,
                            })
                          }
                        >
                          <img
                            src={item.productThumb || item.productImage}
                            loading="lazy"
                            decoding="async"
                            alt={item.productImageAlt || item.productTitle}
                            style={{
                              width: "150px",
                              height: "150px",
                              objectFit: "cover",
                              borderRadius: "8px",
                              display: "block",
                            }}
                          />
                        </s-clickable>
                      ) : (
                        <s-thumbnail alt="No image" size="small-200" />
                      )}
                    </s-table-cell>

                    <s-table-cell
  style={cellStyle}
>
                      <s-box
                        padding="small"
                        background={isActive ? "strong" : multipleGroupBackground}
                        borderRadius="small"
                      >
                        <s-clickable onClick={() => setActiveLineId(item.lineItemId)}>
                          {isBundleRow ? (
                            <s-stack gap="small" direction="inline">
                              <s-text>{swatchesForOrder.length} swatches</s-text>
                              <s-badge tone="warning">Swatch Bundle</s-badge>
                            </s-stack>
                          ) : (
                            <s-stack gap="small">
                              <s-stack gap="small" direction="inline">
                                <s-link href={adminUrl("products", productIdNum)} target="_blank">
                                  {item.sku || "-"}
                                </s-link>
                                {getVariantTypeBadge(item.variantTitle)}
                              </s-stack>
                              {item.colorCode && (
                                <s-text color="subdued">
                                  Color Code: {item.colorCode}
                                </s-text>
                              )}
                            </s-stack>
                          )}
                        </s-clickable>
                      </s-box>
                    </s-table-cell>

                    <s-table-cell
  style={cellStyle}
>
                      <s-box
                        padding="small"
                        background={isActive ? "strong" : multipleGroupBackground}
                        borderRadius="small"
                      >
                        <s-clickable onClick={() => setActiveLineId(item.lineItemId)}>
                          <s-text>{item.binNumber || "-"}</s-text>
                        </s-clickable>
                      </s-box>
                    </s-table-cell>

                    <s-table-cell
  style={cellStyle}
>
                      {currentFilter === "pickedToday" ||
                      currentFilter === "readyToShip" ? (
                        <s-stack gap="small">
                          <s-text>{getPickedByName(item)}</s-text>
                          <div style={{ textAlign: "center" }}>
                            <s-stack gap="small">
                              <s-clickable
                                onClick={() => reprintLabel(item, "bin")}
                              >
                                <s-badge>Reprint Bin Label</s-badge>
                              </s-clickable>
                              <s-clickable
                                onClick={() =>
                                  isBundleRow
                                    ? reprintSwatchBundle(swatchesForOrder)
                                    : reprintLabel(item, "cut")
                                }
                              >
                                <s-badge>Reprint Product Label</s-badge>
                              </s-clickable>
                              <s-clickable
                                onClick={() => openReadyToShipModal(item.orderId)}
                              >
                                <s-badge tone="success">Move to Ready to Ship</s-badge>
                              </s-clickable>
                              <s-clickable
                                onClick={() =>
                                  setMoveToCutListConfirm(
                                    isBundleRow ? swatchesForOrder : [item],
                                  )
                                }
                              >
                                <s-badge tone="caution">Move to Cut List</s-badge>
                              </s-clickable>
                            </s-stack>
                          </div>
                        </s-stack>
                      ) : printedLines.has(item.lineItemId) ? (
                        <s-stack gap="small">
                          <s-badge tone="success">✓ Label sent to printer</s-badge>
                          <s-button
                            variant="tertiary"
                            onClick={() =>
                              isBundleRow
                                ? reprintSwatchBundle(swatchesForOrder)
                                : openPrint(item, true)
                            }
                          >
                            Reprint
                          </s-button>
                          <s-button
                            variant="tertiary"
                            onClick={() => openReadyToShipModal(item.orderId)}
                          >
                            Move to Ready to Ship
                          </s-button>
                        </s-stack>
                      ) : isBundleRow ? (
                        isActive ? (
                          <s-stack gap="small">
                            <s-badge tone="success">✓ Active</s-badge>
                            <s-button
                              variant="primary"
                              onClick={() => printSwatchBundle(swatchesForOrder)}
                            >
                              Print Swatch Labels
                            </s-button>
                          </s-stack>
                        ) : (
                          <s-clickable onClick={() => setActiveLineId(item.lineItemId)}>
                            <s-text color="subdued">Click to activate</s-text>
                          </s-clickable>
                        )
                      ) : readyToPrint.has(item.lineItemId) ? (
                        <s-stack gap="small">
                          <s-badge tone="success">✓ Scan verified</s-badge>
                          {/* Roll ends follow the SAME flow as normal by-the-yard products
                              (client request): scan → Print Labels (bin + product the first
                              time), then Print Product Label. Every non-swatch product shares
                              this path; swatches are the only exception and are handled by the
                              isBundleRow branch above. */}
                          <s-button
                            variant="primary"
                            onClick={() => openPrint(item, !alreadyPrinted)}
                          >
                            {alreadyPrinted ? "Print Product Label" : "Print Labels"}
                          </s-button>
                        </s-stack>
                      ) : isActive ? (
                        <s-stack gap="small">
                          <s-text-field
                            ref={scanInputRef}
                            label="Scan Barcode"
                            labelAccessibilityVisibility="exclusive"
                            placeholder="Scan barcode or SKU"
                            value={barcodeInputs[itemKey] || ""}
                            onInput={(e) =>
                              handleBarcodeScan(itemKey, e.currentTarget.value, item)
                            }
                          />
                          {barcodeErrors[itemKey] === "NO_BARCODE" && (
                            <s-banner tone="warning">
                              <s-text>
                                No barcode or SKU on file. Please add one to this product variant in
                                Shopify before continuing fulfillment.
                              </s-text>
                            </s-banner>
                          )}
                          {barcodeErrors[itemKey] === "MISMATCH" && (
                            <s-banner tone="critical">
                              <s-text>
                                ⚠️ WRONG ITEM SCANNED. Barcode/SKU does not match. Please scan the
                                correct item.
                              </s-text>
                            </s-banner>
                          )}
                        </s-stack>
                      ) : (
                        <s-clickable onClick={() => setActiveLineId(item.lineItemId)}>
                          <s-text color="subdued">Click to activate</s-text>
                        </s-clickable>
                      )}

                      {currentFilter !== "pickedToday" &&
                        currentFilter !== "readyToShip" &&
                        !printedLines.has(item.lineItemId) && (
                          <div style={{ marginTop: "0.5rem" }}>
                            <s-clickable
                              onClick={() =>
                                isHeldRow ? unskipItem(item) : skipItem(item)
                              }
                            >
                              <s-badge tone={isHeldRow ? "info" : "caution"}>
                                {isHeldRow ? "Unskip" : "Skip"}
                              </s-badge>
                            </s-clickable>
                          </div>
                        )}
                    </s-table-cell>

<s-table-cell
  style={cellStyle}
>
                      <s-clickable onClick={() => setActiveLineId(item.lineItemId)}>
                      <s-table-cell
  style={cellStyle}
>
<s-clickable onClick={() => setActiveLineId(item.lineItemId)}>
    {item.orderTags.length > 0 ? (
      <s-stack gap="small" direction="inline">
        {item.orderTags.map((tag) => (
          <s-badge key={tag}>{tag}</s-badge>
        ))}
      </s-stack>
    ) : (
      <s-text>-</s-text>
    )}
  </s-clickable>
</s-table-cell>
                      </s-clickable>
                    </s-table-cell>

                    <s-table-cell
  style={cellStyle}
>
                      {isActive && <s-badge tone="success">✓</s-badge>}
                    </s-table-cell>
                  </s-table-row>
                );
              })
            ))}
          </s-table-body>
        </s-table>
      </s-section>

      <s-modal
        id="product-count-modal"
        heading={`Items in ${productCountModalOrderName}`}
        ref={(el) => {
          if (el && showProductCountModal) {
            el.showOverlay?.();
          } else if (el && !showProductCountModal) {
            el.hideOverlay?.();
          }
        }}
        onHide={() => setShowProductCountModal(false)}
      >
        <s-stack gap="small">
          {productCountModalItems
            .filter((li) => li.sku !== VIRTUAL_SKU)
            .map((li) => {
              const productIdNum = li.product.id.split("/").pop();
              return (
                <s-text key={li.id}>
                  <s-link href={adminUrl("products", productIdNum)} target="_blank">
                    {li.title} — {li.sku}
                  </s-link>
                </s-text>
              );
            })}
        </s-stack>
        <s-button
          slot="primary-action"
          variant="primary"
          onClick={() => setShowProductCountModal(false)}
        >
          Close
        </s-button>
      </s-modal>

      <s-modal
        id="ready-to-ship-modal"
        heading="Mark items as Ready to Ship"
        ref={(el) => {
          if (el && readyToShipModalOrderId) {
            el.showOverlay?.();
          } else if (el && !readyToShipModalOrderId) {
            el.hideOverlay?.();
          }
        }}
        onHide={() => setReadyToShipModalOrderId(null)}
      >
        <s-box padding="base">
          <s-stack gap="small">
            {readyToShipModalOrderId
              ? cutListItems
                  .filter(
                    (i) =>
                      i.orderId === readyToShipModalOrderId &&
                      i.sku !== VIRTUAL_SKU,
                  )
                  .map((i) => {
                    const isPrinted = pickedItems.has(i.lineItemId);
                    const isSelected = readyToShipSelections.has(i.lineItemId);
                    return (
                      <s-clickable
                        key={i.lineItemId}
                        onClick={() =>
                          isPrinted && toggleReadyToShipSelection(i.lineItemId)
                        }
                      >
                        <s-stack gap="small" direction="inline">
                          <s-text type={isSelected ? "strong" : undefined}>
                            {isPrinted ? (isSelected ? "☑" : "☐") : "·"}
                          </s-text>
                          <s-text color={isPrinted ? "base" : "subdued"}>
                            {i.productTitle}
                            {i.variantTitle ? ` — ${i.variantTitle}` : ""}
                            {!isPrinted && " (not yet cut)"}
                          </s-text>
                        </s-stack>
                      </s-clickable>
                    );
                  })
              : null}
          </s-stack>
        </s-box>
        <s-button
          slot="primary-action"
          variant="primary"
          onClick={confirmReadyToShip}
        >
          Confirm
        </s-button>
        <s-button
          slot="secondary-actions"
          onClick={() => setReadyToShipModalOrderId(null)}
        >
          Cancel
        </s-button>
      </s-modal>

      <s-modal
        id="order-note-modal"
        heading={
          noteModalContent?.inventoryWarning
            ? noteModalContent?.note
              ? `Order ${noteModalContent?.orderName ?? ""} — Check Inventory & Note`
              : `Order ${noteModalContent?.orderName ?? ""} — Check Inventory`
            : `Note on Order ${noteModalContent?.orderName ?? ""}`
        }
        ref={noteModalRef}
        onHide={() => setNoteModalContent(null)}
      >
        <s-box padding="base">
          <s-stack direction="inline" gap="large">
            {noteModalContent?.inventoryWarning && (
              <s-box
                padding="base"
                background="subdued"
                borderWidth="base"
                borderColor="base"
                borderRadius="base"
              >
                <s-stack gap="small">
                  <s-badge tone="critical">⚠️ CHECK INVENTORY</s-badge>
                  <s-text>
                    This cut will bring this fabric to 0 or negative. Check
                    inventory before cutting.
                  </s-text>
                </s-stack>
              </s-box>
            )}
            {noteModalContent?.note && (
              <s-box
                padding="base"
                background="subdued"
                borderWidth="base"
                borderColor="base"
                borderRadius="base"
              >
                <s-stack gap="small">
                  <s-badge tone="caution">📝 ORDER NOTE</s-badge>
                  <s-text>{noteModalContent.note}</s-text>
                </s-stack>
              </s-box>
            )}
          </s-stack>
        </s-box>
        <s-button
          slot="primary-action"
          variant="primary"
          onClick={() => {
            noteModalRef.current?.hideOverlay?.();
            setNoteModalContent(null);
          }}
        >
          Acknowledge
        </s-button>
      </s-modal>

      <s-modal
        id="move-to-cut-list-modal"
        heading="Move back to Cut List?"
        ref={moveToCutListModalRef}
        onHide={() => setMoveToCutListConfirm(null)}
      >
        <s-box padding="base">
          <s-text>
            This will place this item back on the cut list, meaning it will
            need to be scanned and cut again as if it had just been ordered.
            Confirm this is what you want?
          </s-text>
        </s-box>
        <s-button
          slot="primary-action"
          variant="primary"
          onClick={() => {
            if (moveToCutListConfirm) {
              moveItemsToCutList(moveToCutListConfirm);
            }
            moveToCutListModalRef.current?.hideOverlay?.();
            setMoveToCutListConfirm(null);
          }}
        >
          Confirm
        </s-button>
        <s-button
          slot="secondary-actions"
          onClick={() => {
            moveToCutListModalRef.current?.hideOverlay?.();
            setMoveToCutListConfirm(null);
          }}
        >
          Cancel
        </s-button>
      </s-modal>

      <s-modal
        id="completion-modal"
        heading="Order Complete"
        ref={completionModalRef}
        onHide={() => acknowledgeCompletion()}
      >
        <s-box padding="base">
          <s-text>{completionMessage}</s-text>
        </s-box>
        <s-button
          slot="primary-action"
          variant="primary"
          onClick={() => {
            completionModalRef.current?.hideOverlay?.();
            acknowledgeCompletion();
          }}
        >
          OK
        </s-button>
      </s-modal>

      <s-modal
        id="image-preview-modal"
        heading={previewImage?.alt || "Product Image"}
        ref={(el) => {
          if (el && previewImage) {
            el.showOverlay?.();
          } else if (el && !previewImage) {
            el.hideOverlay?.();
          }
        }}
        onHide={() => setPreviewImage(null)}
      >
        {previewImage && (
          <s-box padding="base">
            <s-image src={previewImage.url} alt={previewImage.alt} objectFit="contain" />
          </s-box>
        )}
        <s-button slot="primary-action" variant="primary" onClick={() => setPreviewImage(null)}>
          Close
        </s-button>
      </s-modal>
    </s-page>
  );
}

// Delegate ALL errors — including the embedded-session 401 — to Shopify's built-in
// boundary handler, which performs the proper App Bridge re-authentication for an
// embedded app (fresh session token via Shopify). A previous version here caught the 401
// and did `window.location.reload()`; but a raw reload re-requests the iframe with the
// ORIGINAL, now-stale embedded params (id_token/hmac/timestamp), which itself returns the
// bare "401 Unauthorized" page — i.e. the reload could strand the cutter on the very
// screen it was meant to fix. Letting the framework reauthenticate is the correct path.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}