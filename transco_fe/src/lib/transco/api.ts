import { API_BASE_URL } from "./config";
import { getAuthToken } from "./auth";
import type {
  Booking,
  BookingStatus,
  BookingUpdateInput,
  PickupDeliveryJob,
  PickupDeliveryKind,
  PickupDeliveryUpdate,
  CampaignAttachment,
  Consolidation,
  ConsolidationDetail,
  ConsolidationDates,
  ConsolidationFinancials,
  ConsolidationTotals,
  LiveBoxCounts,
  Conversation,
  ConversationChannel,
  ConversationMode,
  CustomerProfile,
  CustomerSource,
  CustomerStatus,
  EmailCampaignResult,
  ImportResult,
  InboxFlags,
  LinkedAccount,
  MediaType,
  Message,
  MessageStatus,
  PackagingActivityResult,
  PeblTrackingInfo,
  ReceiverProfile,
  Segment,
  SegmentFilter,
  SenderType,
  Shipment,
  ShipmentBoxBreakdown,
  ShipmentCreateInput,
  ShipmentHistoryEntry,
  ShipmentHistoryPoint,
  ShipmentReceiverProfile,
  ShipmentStatus,
  ShipmentUpdateInput,
  StaffAccount,
  StaffAccess,
  TrackingResult,
} from "./types";

/**
 * REST client for the transco_be backend, plus the mapping layer between its
 * document shape (customers/messages collections) and this UI's Conversation/
 * Message types.
 */

export interface BackendMessage {
  _id: string;
  customerId: string;
  senderType: SenderType;
  content: string;
  isRead: boolean;
  replyToMessageId: string | null;
  whatsappStatus: MessageStatus | null;
  failureReason?: string | null;
  createdAt: string;
  mediaUrl?: string | null;
  mediaType?: MediaType | null;
  photoDeleted?: boolean;
  voiceDeleted?: boolean;
  staffAlert?: string;
}

export interface BackendCustomer {
  _id: string;
  phoneNumber: string;
  name: string;
  mode: ConversationMode;
  channel?: ConversationChannel;
  needsAttention?: boolean;
  needsAttentionMessage?: { content: string; createdAt: string } | null;
  email?: string;
  notes?: string;
  sources?: CustomerSource[];
  status?: CustomerStatus;
  totalBookings?: number;
  totalShipments?: number;
  shipmentDates?: string[];
  createdByImport?: boolean;
  /** "website_chat": a signed-out visitor typed their name + phone in the chat. */
  addedFrom?: string;
  hasOnlineAccount?: boolean;
  totalRevenue?: number;
  outstandingBalance?: number | null;
  /** Website chats: the My Transco account the visitor was signed in to. */
  linkedAccount?: LinkedAccount | null;
  inbox?: InboxFlags;
  customerCode?: string | null;
}

/**
 * What to show as a conversation's number. A website chat has no phone of
 * its own (its stored "number" is an internal session id): show the signed-in
 * customer's real number, or say plainly that they weren't signed in.
 */
export function contactNumber(c: { channel?: ConversationChannel | undefined; phoneNumber: string; linkedAccount?: LinkedAccount | null | undefined }): string {
  if (c.linkedAccount?.phoneNumber) return c.linkedAccount.phoneNumber;
  if (c.channel === "website") return "Not signed in";
  return c.phoneNumber;
}

export interface BackendShipment {
  _id: string;
  batchNumber: string | null;
  receiverName: string;
  receiverAddress: string;
  receiverPhone: string | null;
  receiverEmail: string | null;
  importedAt: string;
}

export interface BackendCustomerWithMessages extends BackendCustomer {
  messages: BackendMessage[];
  shipments?: BackendShipment[];
}

export interface BackendBooking {
  _id: string;
  customerId: string;
  customerName: string;
  phoneNumber: string;
  requestedDay: string;
  requestedTime: string;
  status: BookingStatus;
  createdAt: string;
  boxSummary?: string | null;
  resolvedDate: string;
  serviceType?: string | null;
  origin?: string | null;
  destination?: string | null;
  cargoType?: string | null;
  boxCount?: number | null;
  weight?: number | null;
  cbm?: number | null;
  price?: number | null;
  paymentStatus?: string | null;
  notes?: string | null;
  shipmentId?: string | null;
  bookingCode?: string | null;
  channel?: string | null;
  declarationStatus?: Booking["declarationStatus"];
  warehouseStatus?: Booking["warehouseStatus"];
  customerNotes?: string | null;
  declarationSubmittedAt?: string | null;
  receiver?: { fullName?: string; town?: string; address?: string; mobile?: string } | null;
  sender?: { address?: string } | null;
  pickupJob?: PickupDeliveryJob | null;
  deliveryJob?: PickupDeliveryJob | null;
  walkIn?: { status?: "submitted" | "finalised"; returning?: boolean; paper?: { enteredBy?: string } } | null;
  contents?: unknown[] | null;
  staffConfirm?: { status?: string } | null;
  deliveryType?: "door" | "collect" | null;
  handover?: "dropoff" | "pickup" | null;
  pickupNote?: string | null;
}

export function mapBooking(b: BackendBooking): Booking {
  return {
    id: b._id,
    customerId: b.customerId,
    customerName: b.customerName,
    phoneNumber: b.phoneNumber,
    // Home pickups have no drop-off day/time (our team arranges it by phone).
    requestedDay: b.requestedDay ?? "",
    requestedTime: b.requestedTime ?? "",
    deliveryType: b.deliveryType ?? null,
    handover: b.handover ?? null,
    pickupNote: b.pickupNote ?? null,
    status: b.status,
    createdAt: b.createdAt,
    boxSummary: b.boxSummary,
    resolvedDate: b.resolvedDate,
    serviceType: b.serviceType,
    origin: b.origin,
    destination: b.destination,
    cargoType: b.cargoType,
    boxCount: b.boxCount,
    weight: b.weight,
    cbm: b.cbm,
    price: b.price,
    paymentStatus: b.paymentStatus,
    notes: b.notes,
    shipmentId: b.shipmentId,
    bookingCode: b.bookingCode,
    channel: b.channel,
    declarationStatus: b.declarationStatus,
    warehouseStatus: b.warehouseStatus,
    customerNotes: b.customerNotes,
    declarationSubmittedAt: b.declarationSubmittedAt,
    receiver: b.receiver?.fullName ? { fullName: b.receiver.fullName, town: b.receiver.town ?? null } : null,
    senderAddress: b.sender?.address || null,
    receiverAddress: b.receiver?.address || null,
    receiverPhone: b.receiver?.mobile || null,
    pickupJob: b.pickupJob ?? null,
    deliveryJob: b.deliveryJob ?? null,
    walkInStatus: b.walkIn?.status ?? null,
    walkInReturning: b.walkIn?.returning ?? null,
    walkInPaperBy: b.walkIn?.paper?.enteredBy ?? null,
    declarationComplete: Boolean(b.declarationSubmittedAt && Array.isArray(b.contents) && b.contents.length),
    staffConfirmed: b.walkIn?.status === "finalised" || b.staffConfirm?.status === "finalised",
  };
}

/** Staff finalise a walk-in at the counter (see transco_be/walkInRoutes.js). */
export interface WalkInFinaliseInput {
  /** Required the first time — the declaration is confirmed once its BL is assigned. */
  hblNumber?: string;
  /** The bulk shipment it goes in, e.g. 57 (optional). */
  batchNumber?: number | null;
  /** Staff's value (AUD) for each item, in the customer's list order — required. */
  contentValues?: number[];
  /** The full item list, as edited by staff at the counter (each with its value). */
  contents?: { category?: string; description: string; condition: "new" | "used" | null; qty: number; value: number }[];
  /** The customer's insurance answer, if staff changed it at the counter. */
  insurance?: boolean;
  weight?: number | null;
  cbm?: number | null;
  officeUse?: {
    freight: number | null;
    pickup: number | null;
    doorToDoor: number | null;
    discount: number | null;
    total: number | null;
  };
  collectionCentre?: string | null;
}

export async function finaliseWalkIn(
  bookingId: string,
  input: WalkInFinaliseInput,
): Promise<{ customerId: string | null; hblNumber: string | null; firstTime: boolean }> {
  const res = await fetch(`${API_BASE_URL}/api/walk-ins/${bookingId}/finalise`, {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; customerId?: string | null; hblNumber?: string | null; firstTime?: boolean };
  if (!res.ok) throw new Error(data.error || `Could not finalise (${res.status})`);
  return { customerId: data.customerId ?? null, hblNumber: data.hblNumber ?? null, firstTime: Boolean(data.firstTime) };
}

/** A 12-hour link token that opens the drop-off form in staff (paper form) mode. */
export async function fetchPaperFormToken(): Promise<string> {
  const res = await fetch(`${API_BASE_URL}/api/walk-ins/paper-link`, { method: "POST", headers: authHeaders() });
  const data = (await res.json().catch(() => ({}))) as { error?: string; token?: string };
  if (!res.ok || !data.token) throw new Error(data.error || `Could not open the form (${res.status})`);
  return data.token;
}

export function mapMessage(m: BackendMessage): Message {
  return {
    id: m._id,
    conversationId: m.customerId,
    sender: m.senderType,
    body: m.content,
    createdAt: m.createdAt,
    status: m.whatsappStatus ?? undefined,
    read: m.senderType === "CUSTOMER" ? m.isRead : undefined,
    failureReason: m.failureReason ?? undefined,
    mediaUrl: m.mediaUrl,
    mediaType: m.mediaType,
    photoDeleted: m.photoDeleted ?? undefined,
    voiceDeleted: m.voiceDeleted ?? undefined,
    staffAlert: m.staffAlert ?? undefined,
  };
}

function mapShipment(s: BackendShipment): ShipmentHistoryEntry {
  return {
    id: s._id,
    batchNumber: s.batchNumber,
    receiverName: s.receiverName,
    receiverAddress: s.receiverAddress,
    receiverPhone: s.receiverPhone,
    receiverEmail: s.receiverEmail,
    importedAt: s.importedAt,
  };
}

interface BackendReceiverProfileRef {
  id: string;
  name: string;
  phone: string | null;
  hblNumbers: string[];
}

/** A live, operationally-tracked shipment (Phase 2) — distinct from
 * BackendShipment above, which is historical Excel-import data only.
 * hblNumber/batchNumber/consolidationId/boxes/totalCbm/totalBoxes/
 * receiverProfile are only present on shipments imported from a batch
 * ledger — absent on shipments created manually via New Shipment. */
export interface BackendShipmentRecord {
  _id: string;
  shipmentNumber: string;
  customerId: string;
  customerName: string | null;
  phoneNumber: string | null;
  bookingId?: string | null;
  hblNumber?: string | null;
  batchNumber?: number | null;
  consolidationId?: string | null;
  serviceType?: string | null;
  origin?: string | null;
  destination?: string | null;
  blNumber?: string | null;
  containerNumber?: string | null;
  cargo?: string | null;
  boxCount?: number | null;
  boxes?: ShipmentBoxBreakdown | null;
  weight?: number | null;
  cbm?: number | null;
  totalCbm?: number | null;
  totalBoxes?: number | null;
  trackingNumber?: string | null;
  receiverProfile?: BackendReceiverProfileRef | null;
  status: ShipmentStatus;
  warehouseStatus?: string | null;
  history: ShipmentHistoryPoint[];
  createdAt: string;
  updatedAt: string;
}

function mapReceiverProfileRef(
  r?: BackendReceiverProfileRef | null,
): ShipmentReceiverProfile | null {
  if (!r) return null;
  return { id: r.id, name: r.name, phone: r.phone, hblNumbers: r.hblNumbers ?? [] };
}

export function mapShipmentRecord(s: BackendShipmentRecord): Shipment {
  return {
    id: s._id,
    shipmentNumber: s.shipmentNumber,
    customerId: s.customerId,
    customerName: s.customerName,
    phoneNumber: s.phoneNumber,
    bookingId: s.bookingId,
    hblNumber: s.hblNumber,
    batchNumber: s.batchNumber,
    consolidationId: s.consolidationId,
    serviceType: s.serviceType,
    origin: s.origin,
    destination: s.destination,
    blNumber: s.blNumber,
    containerNumber: s.containerNumber,
    cargo: s.cargo,
    boxCount: s.boxCount,
    boxes: s.boxes,
    weight: s.weight,
    cbm: s.cbm,
    totalCbm: s.totalCbm,
    totalBoxes: s.totalBoxes,
    trackingNumber: s.trackingNumber,
    receiverProfile: mapReceiverProfileRef(s.receiverProfile),
    status: s.status,
    warehouseStatus: s.warehouseStatus,
    history: s.history ?? [],
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

export function mapConversation(c: BackendCustomerWithMessages): Conversation {
  return {
    id: c._id,
    customerName: c.name,
    phoneNumber: contactNumber(c),
    linkedAccount: c.linkedAccount ?? null,
    inbox: c.inbox,
    customerCode: c.customerCode ?? null,
    mode: c.mode,
    channel: c.channel,
    messages: c.messages.map(mapMessage),
    needsAttention: c.needsAttention === true,
    needsAttentionMessage: c.needsAttentionMessage ?? undefined,
    email: c.email,
    notes: c.notes,
    sources: c.sources,
    status: c.status,
    shipments: c.shipments?.map(mapShipment),
    totalBookings: c.totalBookings,
    totalShipments: c.totalShipments,
    shipmentDates: c.shipmentDates,
    createdByImport: c.createdByImport,
    websiteNoAccount: c.addedFrom === "website_chat" && c.hasOnlineAccount !== true,
    totalRevenue: c.totalRevenue,
    outstandingBalance: c.outstandingBalance,
  };
}

/** Every /api/* route except login and the public web-chat widget now
 * requires this (server-side requireAuth middleware, added Phase 0). */
function authHeaders(): Record<string, string> {
  const token = getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function fetchConversations(): Promise<Conversation[]> {
  const res = await fetch(`${API_BASE_URL}/api/customers`, { headers: authHeaders() });
  if (!res.ok) {
    throw new Error(`Failed to load conversations (${res.status})`);
  }
  const data = (await res.json()) as { customers: BackendCustomerWithMessages[] };
  return data.customers.map(mapConversation);
}

interface BackendCustomerProfile extends BackendCustomerWithMessages {
  bookings: BackendBooking[];
  liveShipments: BackendShipmentRecord[];
  totalBookings: number;
  totalShipments: number;
  totalRevenue: number;
  outstandingBalance: number | null;
  financeDataAvailable: boolean;
  customerCode?: string | null;
  hasOnlineAccount?: boolean;
  phoneVerified?: boolean;
}

/** GET /api/customers/:id/profile — the CRM detail view. Separate from
 * fetchConversations() (the list endpoint) since this pulls a fuller,
 * single-customer aggregate (booking history, finance placeholder
 * fields) that would be wasteful to compute for every row in the list. */
export async function fetchCustomerProfile(customerId: string): Promise<CustomerProfile> {
  const res = await fetch(`${API_BASE_URL}/api/customers/${customerId}/profile`, {
    headers: authHeaders(),
  });
  if (!res.ok) {
    throw new Error(`Failed to load customer profile (${res.status})`);
  }
  const data = (await res.json()) as { customer: BackendCustomerProfile };
  const c = data.customer;
  return {
    ...mapConversation(c),
    bookings: c.bookings.map(mapBooking),
    liveShipments: c.liveShipments.map(mapShipmentRecord),
    financeDataAvailable: c.financeDataAvailable,
    customerCode: c.customerCode ?? null,
    hasOnlineAccount: c.hasOnlineAccount === true,
  };
}

export async function markConversationRead(customerId: string): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/customers/${customerId}/read`, {
    method: "PATCH",
    headers: authHeaders(),
  });
  if (!res.ok) {
    throw new Error(`Failed to mark conversation read (${res.status})`);
  }
}

export async function sendHumanMessage(
  customerId: string,
  content: string,
  replyToMessageId?: string,
): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/customers/${customerId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(replyToMessageId ? { content, replyToMessageId } : { content }),
  });
  if (!res.ok) {
    throw new Error(`Failed to send message (${res.status})`);
  }
}

/** WhatsApp only for now — the website widget has no live-push channel
 * for a staff-initiated message at all yet, so this isn't offered for
 * website customers (the caller should hide the attach button there). */
export async function sendAttachment(
  customerId: string,
  file: File,
  caption?: string,
  replyToMessageId?: string,
): Promise<void> {
  const formData = new FormData();
  formData.append("file", file);
  if (caption) formData.append("caption", caption);
  if (replyToMessageId) formData.append("replyToMessageId", replyToMessageId);
  const res = await fetch(`${API_BASE_URL}/api/customers/${customerId}/attachments`, {
    method: "POST",
    headers: authHeaders(), // no Content-Type — fetch sets the multipart boundary itself
    body: formData,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error ?? `Failed to send attachment (${res.status})`);
  }
}

export async function fetchBookings(): Promise<Booking[]> {
  const res = await fetch(`${API_BASE_URL}/api/bookings`, { headers: authHeaders() });
  if (!res.ok) {
    throw new Error(`Failed to load bookings (${res.status})`);
  }
  const data = (await res.json()) as { bookings: BackendBooking[] };
  return data.bookings.map(mapBooking);
}

export async function deleteBooking(bookingId: string): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/bookings/${bookingId}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) {
    throw new Error(`Failed to delete booking (${res.status})`);
  }
}

export async function updateBookingStatus(bookingId: string, status: BookingStatus): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/bookings/${bookingId}/status`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ status }),
  });
  if (!res.ok) {
    throw new Error(`Failed to update booking status (${res.status})`);
  }
}

/** General field update (Phase 2) — separate endpoint from the
 * status-only PATCH above, which is untouched. Returns the updated
 * booking so the caller can reconcile local state without a refetch. */
export async function updateBooking(
  bookingId: string,
  updates: BookingUpdateInput,
): Promise<Booking> {
  const res = await fetch(`${API_BASE_URL}/api/bookings/${bookingId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    throw new Error(`Failed to update booking (${res.status})`);
  }
  const data = (await res.json()) as { booking: BackendBooking };
  return mapBooking(data.booking);
}

/** Arranged day / status of a booking's home pickup or door delivery —
 * its own endpoint, so the booking status and the PATCHes above are
 * untouched. Returns the updated booking. */
export async function updatePickupDelivery(
  bookingId: string,
  kind: PickupDeliveryKind,
  updates: PickupDeliveryUpdate,
): Promise<Booking> {
  const res = await fetch(`${API_BASE_URL}/api/bookings/${bookingId}/pickup-delivery`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ kind, ...updates }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Failed to update pickup/delivery (${res.status})`);
  }
  const data = (await res.json()) as { booking: BackendBooking };
  return mapBooking(data.booking);
}

/** Sets (or resets) a customer's My Transco password — for a forgotten
 * password, or a known customer who can't receive a WhatsApp code. Staff
 * should confirm who they're speaking to first: this also marks the
 * customer's number as verified (connecting their full history) and signs
 * out any existing My Transco sessions. */
export async function setPortalPassword(
  customerId: string,
  password: string,
): Promise<{ customerCode: string; phoneNumber: string }> {
  const res = await fetch(`${API_BASE_URL}/api/customers/${customerId}/portal-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ password }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    customerCode?: string;
    phoneNumber?: string;
  };
  if (!res.ok || !data.customerCode) {
    throw new Error(data.error || `Failed to set password (${res.status})`);
  }
  return { customerCode: data.customerCode, phoneNumber: data.phoneNumber ?? "" };
}

/** Assigns the customer's BL (HBL) to a booking — creates the booking's
 * shipment if it has none yet, optionally inside a batch. The customer
 * sees it in My Transco straight away. Throws with the backend's own
 * message (e.g. "BL 203115 is already assigned to another shipment"). */
export async function assignBookingBl(
  bookingId: string,
  hblNumber: string,
  batchNumber?: number | null,
): Promise<{ shipmentId: string }> {
  const res = await fetch(`${API_BASE_URL}/api/bookings/${bookingId}/bl`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ hblNumber, batchNumber: batchNumber ?? null }),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; shipment?: { _id: string } };
  if (!res.ok || !data.shipment) {
    throw new Error(data.error || `Failed to assign BL (${res.status})`);
  }
  return { shipmentId: data.shipment._id };
}

// ============================================================
// SHIPMENTS (Phase 2) — live operational tracking
// ============================================================

export async function fetchShipments(filters?: {
  status?: ShipmentStatus;
  customerId?: string;
}): Promise<Shipment[]> {
  const params = new URLSearchParams();
  if (filters?.status) params.set("status", filters.status);
  if (filters?.customerId) params.set("customerId", filters.customerId);
  const query = params.toString();
  const res = await fetch(`${API_BASE_URL}/api/shipments${query ? `?${query}` : ""}`, {
    headers: authHeaders(),
  });
  if (!res.ok) {
    throw new Error(`Failed to load shipments (${res.status})`);
  }
  const data = (await res.json()) as { shipments: BackendShipmentRecord[] };
  return data.shipments.map(mapShipmentRecord);
}

export async function fetchShipment(shipmentId: string): Promise<Shipment> {
  const res = await fetch(`${API_BASE_URL}/api/shipments/${shipmentId}`, {
    headers: authHeaders(),
  });
  if (!res.ok) {
    throw new Error(`Failed to load shipment (${res.status})`);
  }
  const data = (await res.json()) as { shipment: BackendShipmentRecord };
  return mapShipmentRecord(data.shipment);
}

export async function fetchShipmentTimeline(shipmentId: string): Promise<ShipmentHistoryPoint[]> {
  const res = await fetch(`${API_BASE_URL}/api/shipments/${shipmentId}/timeline`, {
    headers: authHeaders(),
  });
  if (!res.ok) {
    throw new Error(`Failed to load shipment timeline (${res.status})`);
  }
  const data = (await res.json()) as { history: ShipmentHistoryPoint[] };
  return data.history;
}

export async function createShipment(input: ShipmentCreateInput): Promise<Shipment> {
  const res = await fetch(`${API_BASE_URL}/api/shipments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error ?? `Failed to create shipment (${res.status})`);
  }
  const data = (await res.json()) as { shipment: BackendShipmentRecord };
  return mapShipmentRecord(data.shipment);
}

export async function updateShipment(
  shipmentId: string,
  updates: ShipmentUpdateInput,
): Promise<Shipment> {
  const res = await fetch(`${API_BASE_URL}/api/shipments/${shipmentId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error ?? `Failed to update shipment (${res.status})`);
  }
  const data = (await res.json()) as { shipment: BackendShipmentRecord };
  return mapShipmentRecord(data.shipment);
}

// ============================================================
// CONSOLIDATIONS (shipment batches) + RECEIVERS
// ============================================================

interface BackendConsolidation {
  _id: string;
  batchNumber: number;
  label: string;
  peNumber: string | null;
  hblRange: { from: string; to: string };
  totals: ConsolidationTotals;
  paymentTotals: { zeller: number; eft: number; cash: number };
  financials: ConsolidationFinancials;
  financialsNote?: string | null;
  incomeFromCosting?: { withCosting: number; hbls: number; income: number; expense: number };
  incomeManual?: boolean;
  expensesManual?: boolean;
  dates: ConsolidationDates;
  importedShipmentCount: number;
  liveBoxes?: LiveBoxCounts;
  createdAt: string;
  updatedAt: string;
}

function mapConsolidation(c: BackendConsolidation): Consolidation {
  return {
    id: c._id,
    batchNumber: c.batchNumber,
    label: c.label,
    peNumber: c.peNumber,
    hblRange: c.hblRange,
    totals: c.totals,
    paymentTotals: c.paymentTotals,
    financials: c.financials,
    financialsNote: c.financialsNote,
    incomeFromCosting: c.incomeFromCosting,
    incomeManual: !!c.incomeManual,
    expensesManual: !!c.expensesManual,
    dates: c.dates,
    importedShipmentCount: c.importedShipmentCount,
    liveBoxes: c.liveBoxes,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

export async function fetchConsolidations(): Promise<Consolidation[]> {
  return (await fetchShipmentBoard()).consolidations;
}

/** Shipments with live box counts, plus BLs waiting for a shipment. */
export async function fetchShipmentBoard(): Promise<{ consolidations: Consolidation[]; waiting: LiveBoxCounts | null }> {
  const res = await fetch(`${API_BASE_URL}/api/consolidations`, { headers: authHeaders() });
  if (!res.ok) {
    throw new Error(`Failed to load shipment batches (${res.status})`);
  }
  const data = (await res.json()) as { consolidations: BackendConsolidation[]; waiting?: LiveBoxCounts };
  return { consolidations: data.consolidations.map(mapConsolidation), waiting: data.waiting ?? null };
}

/** The next free BL number, suggested at drop-off (null if none yet). */
export async function fetchNextBl(): Promise<string | null> {
  const res = await fetch(`${API_BASE_URL}/api/next-bl`, { headers: authHeaders() });
  if (!res.ok) return null;
  const data = (await res.json()) as { nextBl?: string | null };
  return data.nextBl ?? null;
}

/** Move a BL to another shipment (container), or out of one (null). The same record moves — never a copy. */
export async function moveShipment(shipmentId: string, batchNumber: number | null): Promise<{ from: number | null; to: number | null }> {
  const res = await fetch(`${API_BASE_URL}/api/shipments/${shipmentId}/move`, {
    method: "PATCH",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ batchNumber }),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; from?: number | null; to?: number | null };
  if (!res.ok) throw new Error(data.error || `Could not move it (${res.status})`);
  return { from: data.from ?? null, to: data.to ?? null };
}

/** Start a new shipment (container), e.g. Shipment 59 — no customers yet; they join when their BL is assigned. */
export async function createConsolidation(input: {
  batchNumber?: number | null;
  peNumber?: string | null;
  departureDate?: string | null;
  arrivalDate?: string | null;
}): Promise<Consolidation> {
  const res = await fetch(`${API_BASE_URL}/api/consolidations`, {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; consolidation?: BackendConsolidation };
  if (!res.ok || !data.consolidation) throw new Error(data.error || `Could not create the shipment (${res.status})`);
  return mapConsolidation(data.consolidation);
}

/** Fix a shipment typed in wrong. Send only what changed; dates are YYYY-MM-DD or null. */
export async function updateConsolidation(
  consolidationId: string,
  input: {
    batchNumber?: number;
    peNumber?: string | null;
    departureDate?: string | null;
    arrivalDate?: string | null;
    peblEta?: string | null;
    peblDeliveryDate?: string | null;
    grossIncome?: number | null;
    totalExpenses?: number | null;
  },
): Promise<Consolidation> {
  const res = await fetch(`${API_BASE_URL}/api/consolidations/${consolidationId}`, {
    method: "PATCH",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; consolidation?: BackendConsolidation };
  if (!res.ok || !data.consolidation) throw new Error(data.error || `Could not save the shipment (${res.status})`);
  return mapConsolidation(data.consolidation);
}

/** Only works for an empty shipment — the backend refuses if it still has HBLs. */
export async function deleteConsolidation(consolidationId: string): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/consolidations/${consolidationId}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `Could not delete the shipment (${res.status})`);
  }
}

interface BackendConsolidationDetail extends BackendConsolidation {
  shipments: BackendShipmentRecord[];
}

export async function fetchConsolidation(consolidationId: string): Promise<ConsolidationDetail> {
  const res = await fetch(`${API_BASE_URL}/api/consolidations/${consolidationId}`, {
    headers: authHeaders(),
  });
  if (!res.ok) {
    throw new Error(`Failed to load batch (${res.status})`);
  }
  const data = (await res.json()) as { consolidation: BackendConsolidationDetail };
  return {
    ...mapConsolidation(data.consolidation),
    shipments: data.consolidation.shipments.map(mapShipmentRecord),
  };
}

interface BackendReceiverProfile {
  _id: string;
  name: string;
  phone: string | null;
  email: string | null;
  identityDocument: { type: string; number: string } | null;
  address: string | null;
  hblNumbers: string[];
  shipments: BackendShipmentRecord[];
}

export async function fetchReceiver(receiverId: string): Promise<ReceiverProfile> {
  const res = await fetch(`${API_BASE_URL}/api/receivers/${receiverId}`, {
    headers: authHeaders(),
  });
  if (!res.ok) {
    throw new Error(`Failed to load receiver (${res.status})`);
  }
  const data = (await res.json()) as { receiver: BackendReceiverProfile };
  const r = data.receiver;
  return {
    id: r._id,
    name: r.name,
    phone: r.phone,
    email: r.email,
    identityDocument: r.identityDocument,
    address: r.address,
    hblNumbers: r.hblNumbers ?? [],
    shipments: r.shipments.map(mapShipmentRecord),
  };
}

// ============================================================
// PACKAGING ACTIVITY (usage analytics — not stock, not sales)
// ============================================================

export async function fetchPackagingActivity(filters?: {
  from?: string | undefined;
  to?: string | undefined;
  destination?: string | undefined;
  batchId?: string | undefined;
}): Promise<PackagingActivityResult> {
  const params = new URLSearchParams();
  if (filters?.from) params.set("from", filters.from);
  if (filters?.to) params.set("to", filters.to);
  if (filters?.destination) params.set("destination", filters.destination);
  if (filters?.batchId) params.set("batchId", filters.batchId);
  const query = params.toString();
  const res = await fetch(`${API_BASE_URL}/api/packaging/activity${query ? `?${query}` : ""}`, {
    headers: authHeaders(),
  });
  if (!res.ok) {
    throw new Error(`Failed to load packaging activity (${res.status})`);
  }
  return (await res.json()) as PackagingActivityResult;
}

// ============================================================
// TRACKING (PEBL lookup)
// ============================================================

interface BackendTrackingResult {
  blNumber: string;
  peblFound: boolean;
  pebl: PeblTrackingInfo | null;
  shipment: BackendShipmentRecord | null;
}

export async function fetchTracking(blNumber: string): Promise<TrackingResult> {
  const res = await fetch(`${API_BASE_URL}/api/tracking/${encodeURIComponent(blNumber)}`, {
    headers: authHeaders(),
  });
  const data = (await res.json().catch(() => null)) as
    BackendTrackingResult | { error: string } | null;
  if (!res.ok) {
    const message = data && "error" in data ? data.error : undefined;
    throw new Error(message ?? `Failed to look up tracking (${res.status})`);
  }
  const result = data as BackendTrackingResult;
  return {
    blNumber: result.blNumber,
    peblFound: result.peblFound,
    pebl: result.pebl,
    shipment: result.shipment ? mapShipmentRecord(result.shipment) : null,
  };
}

// ============================================================
// SETTINGS — staff accounts + your own password
// ============================================================

interface BackendStaffAccount {
  _id: string;
  email: string;
  name: string;
  createdAt?: string;
  role?: string | null;
  pages?: string[];
}

function mapStaffAccount(s: BackendStaffAccount): StaffAccount {
  return { id: s._id, email: s.email, name: s.name, createdAt: s.createdAt, role: s.role ?? null, pages: s.pages ?? [] };
}

export async function fetchStaff(): Promise<StaffAccount[]> {
  const res = await fetch(`${API_BASE_URL}/api/staff`, { headers: authHeaders() });
  if (!res.ok) {
    throw new Error(`Failed to load staff accounts (${res.status})`);
  }
  const data = (await res.json()) as { staff: BackendStaffAccount[] };
  return data.staff.map(mapStaffAccount);
}

/** Staff list plus whether the signed-in staff member may add/remove staff (the Transco admin only). */
export async function fetchStaffWithAccess(): Promise<{
  staff: StaffAccount[];
  canManage: boolean;
  pageOptions: { key: string; label: string }[];
  warehousePages: string[];
}> {
  const res = await fetch(`${API_BASE_URL}/api/staff`, { headers: authHeaders() });
  if (!res.ok) throw new Error(`Failed to load staff accounts (${res.status})`);
  const data = (await res.json()) as {
    staff: BackendStaffAccount[];
    canManage?: boolean;
    pageOptions?: { key: string; label: string }[];
    warehousePages?: string[];
  };
  return {
    staff: data.staff.map(mapStaffAccount),
    canManage: data.canManage === true,
    pageOptions: data.pageOptions ?? [],
    warehousePages: data.warehousePages ?? [],
  };
}

/** Admin only: what a staff member can open (Admin / Warehouse / Custom pages). */
export async function updateStaffAccess(staffId: string, access: StaffAccess): Promise<StaffAccount> {
  const res = await fetch(`${API_BASE_URL}/api/staff/${staffId}/access`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(access),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `Failed to change access (${res.status})`);
  return mapStaffAccount(data.staff as BackendStaffAccount);
}

/** Admin: change the name shown in the console (sign-in email and password stay). */
export async function renameStaff(staffId: string, name: string): Promise<StaffAccount> {
  const res = await fetch(`${API_BASE_URL}/api/staff/${staffId}/name`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ name }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `Failed to change the name (${res.status})`);
  return mapStaffAccount(data.staff as BackendStaffAccount);
}

export async function createStaff(info: {
  email: string;
  name: string;
  password: string;
  role?: StaffAccess["role"];
  pages?: string[];
}): Promise<StaffAccount> {
  const res = await fetch(`${API_BASE_URL}/api/staff`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(info),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error ?? `Failed to create staff account (${res.status})`);
  }
  return mapStaffAccount(data.staff as BackendStaffAccount);
}

export async function deleteStaff(staffId: string): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/staff/${staffId}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error ?? `Failed to remove staff account (${res.status})`);
  }
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/auth/password`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error ?? `Failed to change password (${res.status})`);
  }
}

// Company details (Settings → Company). Only an admin saves (canEdit).
export type CompanyField = {
  key: string;
  group: string;
  label: string;
  default: string;
  value: string;
  type?: "colour";
  multiline?: boolean;
  hint?: string;
};
export type CompanySettings = {
  fields: CompanyField[];
  logo: string | null;
  canEdit: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
};

export async function fetchCompanySettings(): Promise<CompanySettings> {
  const res = await fetch(`${API_BASE_URL}/api/company`, { headers: authHeaders() });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `Failed to load company details (${res.status})`);
  return data as CompanySettings;
}

// logo: a data URL to set, null to remove.
export async function saveCompanySettings(values: Record<string, string>, logo: string | null): Promise<CompanySettings> {
  const res = await fetch(`${API_BASE_URL}/api/company`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ values, logo }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `Failed to save company details (${res.status})`);
  return data as CompanySettings;
}

export async function setCustomerMode(customerId: string, mode: ConversationMode): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/customers/${customerId}/mode`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ mode }),
  });
  if (!res.ok) {
    throw new Error(`Failed to update mode (${res.status})`);
  }
}

/** Pin / archive / mute / mark unread / staff / delete — one or more flags. */
export async function setInboxFlags(customerId: string, flags: InboxFlags): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/customers/${customerId}/inbox`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(flags),
  });
  if (!res.ok) {
    throw new Error(`Failed to update chat (${res.status})`);
  }
}

/** Link a website chat to a customer (null = unlink). Staff-side only. */
export async function linkChatToCustomer(
  chatId: string,
  customerId: string | null,
): Promise<{ name: string; linkedAccount: LinkedAccount | null }> {
  const res = await fetch(`${API_BASE_URL}/api/customers/${chatId}/link`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ customerId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Failed to link chat (${res.status})`);
  return data;
}

export interface PauseState {
  websitePaused: boolean;
  whatsappPaused: boolean;
}

export async function fetchPauseState(): Promise<PauseState> {
  const res = await fetch(`${API_BASE_URL}/api/settings/pause-state`, { headers: authHeaders() });
  if (!res.ok) {
    throw new Error(`Failed to load pause state (${res.status})`);
  }
  return (await res.json()) as PauseState;
}

export interface PauseMessage {
  message: string;
  isDefault: boolean;
  defaultMessage: string;
}

export async function fetchPauseMessage(): Promise<PauseMessage> {
  const res = await fetch(`${API_BASE_URL}/api/settings/pause-message`, { headers: authHeaders() });
  if (!res.ok) {
    throw new Error(`Failed to load the paused message (${res.status})`);
  }
  return (await res.json()) as PauseMessage;
}

/** An empty message resets it to the built-in default. */
export async function savePauseMessage(message: string): Promise<PauseMessage> {
  const res = await fetch(`${API_BASE_URL}/api/settings/pause-message`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ message }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Failed to save the paused message (${res.status})`);
  }
  return (await res.json()) as PauseMessage;
}

// ---- Agent knowledge (console → Agent Transco) ----

export interface AgentDetail {
  key: string;
  group: string;
  label: string;
  default: string;
  value: string;
  adminOnly?: boolean;
}

export interface AgentSection {
  key: string;
  title: string;
  default: string;
  text: string;
}

export interface AgentKnowledge {
  details: AgentDetail[];
  sections: AgentSection[];
  updatedAt: string | null;
  updatedBy: string | null;
  isAdmin: boolean;
}

export interface AgentKnowledgeVersion {
  id: string;
  updatedAt: string | null;
  updatedBy: string | null;
  replacedAt: string;
}

async function agentKnowledgeRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE_URL}/api/agent-knowledge${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...authHeaders(), ...(init.headers || {}) },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Agent knowledge request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export const fetchAgentKnowledge = () => agentKnowledgeRequest<AgentKnowledge>("");

/** Ask AI page: the bot's answer to a question staff type in (nothing is saved). */
export async function askAi(question: string, sessionId: string) {
  const res = await fetch(`${API_BASE_URL}/api/ask-ai`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ question, sessionId }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `Ask AI failed (${res.status})`);
  return body as { reply: string; unsure: boolean };
}

// A customer's voice note (downloaded from the office WhatsApp Web) → what
// they said. `unsure` = it couldn't make it out.
export async function seePhoto(photo: { data: string; mimeType: string }) {
  const res = await fetch(`${API_BASE_URL}/api/ask-ai/see`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ photo }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `Photo failed (${res.status})`);
  return body as { text: string };
}

export async function hearVoiceNote(voice: { data: string; mimeType: string }) {
  const res = await fetch(`${API_BASE_URL}/api/ask-ai/hear`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ voice }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `Voice note failed (${res.status})`);
  return body as { text: string; unsure: boolean };
}

// ---- Ask AI customer threads (one saved chat per office-WhatsApp customer) ----

export interface AiThreadMessage {
  id: string;
  from: "customer" | "us";
  text: string;
  at: string;
  by?: string;
  ai?: boolean;
  unsure?: boolean;
  editedBy?: string;
}

export interface AiThreadRow {
  _id: string;
  name: string;
  phone: string;
  updatedAt: string;
  last: { from: "customer" | "us"; text: string } | null;
}

export interface AiThread extends Omit<AiThreadRow, "last"> {
  messages: AiThreadMessage[];
  summary?: string;
  /** Set by "Save as customer": the Customers record this chat belongs to. */
  customerId?: string;
  customerName?: string;
}

async function aiThreadRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE_URL}/api/ask-ai/threads${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...authHeaders(), ...(init.headers || {}) },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `Request failed (${res.status})`);
  return body as T;
}

export const fetchAiThreads = () => aiThreadRequest<{ threads: AiThreadRow[] }>("").then((r) => r.threads);
export const createAiThread = (name: string, phone: string) =>
  aiThreadRequest<{ thread: { _id: string }; existed?: boolean }>("", { method: "POST", body: JSON.stringify({ name, phone }) });
/** A customer's own Ask AI chat — the linked one, or one started for them. */
export const openAiThreadForCustomer = (customerId: string) =>
  aiThreadRequest<{ thread: { _id: string }; existed?: boolean }>(`/for-customer/${encodeURIComponent(customerId)}`, { method: "POST" });
export const fetchAiThread = (id: string) => aiThreadRequest<{ thread: AiThread }>(`/${id}`).then((r) => r.thread);
export const updateAiThread = (id: string, body: { name?: string; phone?: string; deleted?: boolean }) =>
  aiThreadRequest<{ ok: true }>(`/${id}`, { method: "PATCH", body: JSON.stringify(body) });
export const addAiThreadMessage = (id: string, text: string, from: "customer" | "us", askAi: boolean) =>
  aiThreadRequest<{ thread: AiThread; aiError: string | null }>(`/${id}/messages`, {
    method: "POST",
    body: JSON.stringify({ text, from, askAi }),
  });
export const importAiThreadMessages = (id: string, messages: { from: "customer" | "us"; text: string; at: string | null }[], askAi: boolean) =>
  aiThreadRequest<{ thread: AiThread; added: number; skipped: number; aiError: string | null }>(`/${id}/import`, {
    method: "POST",
    body: JSON.stringify({ messages, askAi }),
  });
export const saveAiThreadCustomer = (id: string, name: string, phone: string) =>
  aiThreadRequest<{ thread: AiThread; existed: boolean; customer: { id: string; name: string } }>(`/${id}/save-customer`, {
    method: "POST",
    body: JSON.stringify({ name, phone }),
  });
export const suggestAiThreadReply = (id: string) =>
  aiThreadRequest<{ thread: AiThread }>(`/${id}/suggest`, { method: "POST" }).then((r) => r.thread);
export const editAiThreadMessage = (id: string, msgId: string, body: { text?: string; remove?: boolean }) =>
  aiThreadRequest<{ thread: AiThread }>(`/${id}/messages/${msgId}`, { method: "PATCH", body: JSON.stringify(body) }).then((r) => r.thread);

export const saveAgentKnowledge = (body: { details: Record<string, string>; sections: Record<string, string> }) =>
  agentKnowledgeRequest<AgentKnowledge>("", { method: "PUT", body: JSON.stringify(body) });

export const fetchAgentKnowledgeHistory = () =>
  agentKnowledgeRequest<{ versions: AgentKnowledgeVersion[] }>("/history").then((r) => r.versions);

export const restoreAgentKnowledge = (id: string) =>
  agentKnowledgeRequest<AgentKnowledge>(`/history/${encodeURIComponent(id)}/restore`, { method: "POST" });

// ---- Bot questions & answers (Agent Transco → Questions & answers) ----

export interface AgentFaq {
  id: string;
  question: string;
  answer: string;
  enabled: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

export type AgentFaqInput = Pick<AgentFaq, "question" | "answer" | "enabled">;

export const fetchAgentFaqs = () => agentKnowledgeRequest<{ faqs: AgentFaq[] }>("/faqs").then((r) => r.faqs);

export const createAgentFaq = (body: AgentFaqInput) =>
  agentKnowledgeRequest<AgentFaq>("/faqs", { method: "POST", body: JSON.stringify(body) });

export const updateAgentFaq = (id: string, body: AgentFaqInput) =>
  agentKnowledgeRequest<AgentFaq>(`/faqs/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body) });

export async function deleteAgentFaq(id: string): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/agent-knowledge/faqs/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Delete failed (${res.status})`);
  }
}

// ---- Loading sheet (Shipments → Shipment NN; "landing" in code/URLs) ----

export interface LandingSheet {
  shipment: { id: string; batchNumber: number; label: string; peNumber: string | null; etd: string | null };
  columns: { key: string; label: string }[];
  rows: {
    shipmentId: string;
    hbl: string;
    date: string;
    memo: string;
    destination: string;
    counts: Record<string, number>;
    cbm: number | null;
    cbmToCheck: boolean;
    boxes: number;
  }[];
  totals: { hbls: number; doorDeliveries: number; counts: Record<string, number>; cbm: number; cbmToCheck: number; boxes: number };
}

export async function fetchLandingSheet(consolidationId: string): Promise<LandingSheet> {
  const res = await fetch(`${API_BASE_URL}/api/consolidations/${encodeURIComponent(consolidationId)}/landing-sheet`, { headers: authHeaders() });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Failed to load the loading sheet (${res.status})`);
  }
  return ((await res.json()) as { landingSheet: LandingSheet }).landingSheet;
}

/** Downloads the loading sheet PDF (the file staff send to the PE operations team). */
export async function downloadLandingSheetPdf(consolidationId: string, batchNumber: number): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/consolidations/${encodeURIComponent(consolidationId)}/landing-sheet.pdf`, { headers: authHeaders() });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Failed to make the PDF (${res.status})`);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = `Loading-sheet-Shipment-${batchNumber}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ---- Finance (console → Finance; backend finance.js) ----

export interface FinanceShipmentSummary {
  id: string;
  batchNumber: number;
  label: string;
  peNumber: string | null;
  etd: string | null;
  hbls: number;
  financials: ConsolidationFinancials;
}

export type FinancePayKey = "cash" | "zeller" | "payid" | "eftpos" | "bank" | "other";

export interface FinanceRow {
  shipmentId: string;
  bookingId: string | null;
  hbl: string;
  date: string;
  memo: string;
  destination: string;
  counts: Record<string, number>;
  cbm: number | null;
  boxes: number;
  /** costing = read from the BL's costing sheet; sheet = imported shipment sheet; none = no costing yet. */
  source: "costing" | "sheet" | "none";
  paid: Record<FinancePayKey, number>;
  paidTotal: number;
  income: number;
  owing: number;
  costs: Record<string, number>;
  expense: number;
  profit: number;
  checks: string[];
}

export interface FinanceSheet {
  shipment: { id: string; batchNumber: number; label: string; peNumber: string | null };
  boxColumns: { key: string; label: string }[];
  payColumns: { key: FinancePayKey; label: string }[];
  costColumns: { key: string; label: string }[];
  rows: FinanceRow[];
  totals: {
    hbls: number;
    counts: Record<string, number>;
    cbm: number;
    boxes: number;
    paid: Record<FinancePayKey, number>;
    paidTotal: number;
    income: number;
    owing: number;
    costs: Record<string, number>;
    expense: number;
    profit: number;
    noCosting: number;
    unpaid: number;
    toCheck: number;
  };
}

export interface CostRates {
  rates: Record<string, number | null>;
  /** Items staff added: an "Other" costing line with this name costs qty × rate. */
  custom: { name: string; rate: number }[];
  labels: Record<string, string>;
  updatedAt: string | null;
  updatedBy: string | null;
}

async function financeJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE_URL}/api/finance${path}`, {
    ...init,
    headers: { ...authHeaders(), ...(init?.body ? { "Content-Type": "application/json" } : {}) },
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export async function fetchFinanceShipments(): Promise<FinanceShipmentSummary[]> {
  return (await financeJson<{ shipments: FinanceShipmentSummary[] }>("/shipments")).shipments;
}

export async function fetchFinanceSheet(consolidationId: string): Promise<FinanceSheet> {
  return (await financeJson<{ finance: FinanceSheet }>(`/shipments/${encodeURIComponent(consolidationId)}`)).finance;
}

/** Downloads the shipment's finance sheet as Excel (same columns as the hand-made sheet). */
export async function downloadFinanceXlsx(consolidationId: string, batchNumber: number): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/finance/shipments/${encodeURIComponent(consolidationId)}/sheet.xlsx`, { headers: authHeaders() });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Failed to make the Excel file (${res.status})`);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = `Finance-Shipment-${batchNumber}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function fetchCostRates(): Promise<CostRates> {
  return financeJson<CostRates>("/rates");
}

export async function saveCostRates(
  rates: Record<string, number | null>,
  custom: { name: string; rate: string }[],
): Promise<CostRates> {
  return financeJson<CostRates>("/rates", { method: "PUT", body: JSON.stringify({ ...rates, custom }) });
}

// ---- Prices & promotions (console → Prices & Promotions) ----

export interface PriceItem {
  key: string;
  group: string;
  label: string;
  default: number;
  value: number;
}

export type PromoType = "percent" | "amount" | "special_price" | "free_third";

export interface Promotion {
  id: string;
  name: string;
  enabled: boolean;
  type: PromoType;
  value: number;
  appliesTo: "freight" | "freight_delivery" | "order";
  items: "tea_chest" | "all_boxes" | "tv" | "any";
  mode: "sea" | "air" | "any";
  country: "sri_lanka" | "india" | "any";
  minBoxes: number;
  startsOn: string;
  endsOn: string;
  message: { en: string; si: string; ta: string };
  active?: boolean;
}

export interface PriceSettings {
  prices: PriceItem[];
  promotions: Promotion[];
  updatedAt: string | null;
  updatedBy: string | null;
  isAdmin: boolean;
}

async function pricesRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE_URL}/api/prices${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...authHeaders(), ...(init.headers || {}) },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Prices request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export const fetchPriceSettings = () => pricesRequest<PriceSettings>("");

export const savePriceSettings = (body: { values: Record<string, number | string>; promotions: Promotion[] }) =>
  pricesRequest<PriceSettings>("", { method: "PUT", body: JSON.stringify(body) });

export const fetchPriceHistory = () => pricesRequest<{ versions: AgentKnowledgeVersion[] }>("/history").then((r) => r.versions);

export const restorePriceVersion = (id: string) =>
  pricesRequest<PriceSettings>(`/history/${encodeURIComponent(id)}/restore`, { method: "POST" });

export interface DashboardSummary {
  todaysBookings: number;
  newCustomersToday: number;
  unreadConversations: number;
  attentionConversations: number;
  activeShipments: number;
  /** Unread OR flagged for staff, counted once. Absent on older backends. */
  conversationsWaiting?: number;
  /** Declarations the customer filled online that staff haven't checked yet. */
  declarationsToCheck?: number;
  /** Boxes received at the warehouse but no shipment/BL yet. */
  blsToAssign?: number;
  todaysDropOffs?: {
    id: string;
    customerName: string | null;
    time: string | null;
    bookingCode: string | null;
    status: string;
    boxSummary: string | null;
  }[];
}

export async function fetchDashboardSummary(): Promise<DashboardSummary> {
  const res = await fetch(`${API_BASE_URL}/api/dashboard/summary`, { headers: authHeaders() });
  if (!res.ok) {
    throw new Error(`Failed to load dashboard summary (${res.status})`);
  }
  return (await res.json()) as DashboardSummary;
}

/** Send only the flag(s) you want to change — e.g. `{ websitePaused: true }`
 * to pause just the website bot, or both flags together for "Stop All"/
 * "Resume All". Whatever isn't included is left as it was. */
export async function setPauseState(partial: Partial<PauseState>): Promise<PauseState> {
  const res = await fetch(`${API_BASE_URL}/api/settings/pause-state`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(partial),
  });
  if (!res.ok) {
    throw new Error(`Failed to update pause state (${res.status})`);
  }
  return (await res.json()) as PauseState;
}

export async function updateContactInfo(
  customerId: string,
  info: { email?: string; notes?: string; name?: string },
): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/customers/${customerId}/contact-info`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(info),
  });
  if (!res.ok) {
    throw new Error(`Failed to update contact info (${res.status})`);
  }
}

export async function updateCustomerStatus(
  customerId: string,
  status: CustomerStatus,
): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/customers/${customerId}/status`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ status }),
  });
  if (!res.ok) {
    throw new Error(`Failed to update customer status (${res.status})`);
  }
}

/** Staff-entered contact with no prior conversation — matched against
 * existing customers by phone on the backend, so re-adding a number that
 * already exists merges "manual" into its sources instead of duplicating. */
export async function createManualContact(info: {
  name: string;
  phone: string;
  email?: string | undefined;
  notes?: string | undefined;
}): Promise<Conversation> {
  const res = await fetch(`${API_BASE_URL}/api/customers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(info),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error ?? `Failed to create contact (${res.status})`);
  }
  const data = (await res.json()) as { customer: BackendCustomer };
  return mapConversation({ ...data.customer, messages: [], shipments: [] });
}

export async function sendEmailCampaign(
  customerIds: string[],
  subject: string,
  body: string,
  attachment?: CampaignAttachment | undefined,
): Promise<EmailCampaignResult> {
  const res = await fetch(`${API_BASE_URL}/api/campaigns/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ customerIds, subject, body, attachment: attachment ?? null }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error ?? `Failed to send campaign (${res.status})`);
  }
  return data as EmailCampaignResult;
}

export interface PortalMessageResult {
  requested: number;
  sent: number;
  skippedNoAccount: number;
  skippedExcludedStatus: number;
  failed: number;
  /** dryRun only: how many have a My Transco account and can get it. */
  willReach?: number;
}

/** One staff message into each customer's My Transco chat. dryRun = counts only. */
export async function sendPortalMessage(
  customerIds: string[],
  body: string,
  dryRun = false,
  /** A flyer/photo (JPG/PNG) shown with the message in each chat. */
  image?: { data: string; mimeType: string } | undefined,
): Promise<PortalMessageResult> {
  const res = await fetch(`${API_BASE_URL}/api/campaigns/portal`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ customerIds, body, dryRun, ...(image ? { image } : {}) }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error ?? `Failed to send the My Transco message (${res.status})`);
  }
  return data as PortalMessageResult;
}

interface BackendSegment {
  _id: string;
  name: string;
  filter: SegmentFilter;
}

function mapSegment(s: BackendSegment): Segment {
  return { id: s._id, name: s.name, filter: s.filter };
}

export async function fetchSegments(): Promise<Segment[]> {
  const res = await fetch(`${API_BASE_URL}/api/segments`, { headers: authHeaders() });
  if (!res.ok) {
    throw new Error(`Failed to load segments (${res.status})`);
  }
  const data = (await res.json()) as { segments: BackendSegment[] };
  return data.segments.map(mapSegment);
}

export async function createSegment(name: string, filter: SegmentFilter): Promise<Segment> {
  const res = await fetch(`${API_BASE_URL}/api/segments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ name, filter }),
  });
  if (!res.ok) {
    throw new Error(`Failed to save segment (${res.status})`);
  }
  const data = (await res.json()) as { segment: BackendSegment };
  return mapSegment(data.segment);
}

export async function importCustomersFile(file: File): Promise<ImportResult> {
  const formData = new FormData();
  formData.append("file", file);
  const res = await fetch(`${API_BASE_URL}/api/imports/customers`, {
    method: "POST",
    headers: authHeaders(), // no Content-Type — fetch sets the multipart boundary itself
    body: formData,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error ?? `Failed to import file (${res.status})`);
  }
  return data as ImportResult;
}

export interface ShipmentSheetRow {
  sheetRow: number;
  hbl: string | null;
  date: string | null;
  sender: string;
  senderPhone: string;
  customer: "new" | "existing";
  existingCustomerName: string | null;
  receiver: string;
  boxes: string;
  totalBoxes: number;
  income: number | null;
  paid: number;
  state: "new" | "already imported" | "problem";
  problems: string[];
}

export interface ShipmentSheetResult {
  committed: boolean;
  created?: number;
  fileName: string;
  detectedBatchNumber: number | null;
  summary: {
    batchNumber: number;
    shipmentGroup: "new" | "existing";
    rowsInSheet: number;
    newHbls: number;
    alreadyImported: number;
    problems: number;
    newCustomers: number;
    existingCustomers: number;
    income: number;
    paid: number;
  };
  rows: ShipmentSheetRow[];
}

/**
 * Upload a "TRANSCO DASHBOARD - Shipment#NN" sheet. commit=false only
 * previews; commit=true imports the new HBLs (existing ones are skipped).
 */
export async function importShipmentSheet(
  file: File,
  opts: { batchNumber?: number | null | undefined; label?: string | undefined; commit: boolean },
): Promise<ShipmentSheetResult> {
  const formData = new FormData();
  formData.append("file", file);
  if (opts.batchNumber) formData.append("batchNumber", String(opts.batchNumber));
  if (opts.label) formData.append("label", opts.label);
  formData.append("commit", String(opts.commit));
  const res = await fetch(`${API_BASE_URL}/api/imports/shipment-sheet`, {
    method: "POST",
    headers: authHeaders(),
    body: formData,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `Could not read the sheet (${res.status})`);
  return data as ShipmentSheetResult;
}

export async function deleteSegment(segmentId: string): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/segments/${segmentId}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok) {
    throw new Error(`Failed to delete segment (${res.status})`);
  }
}
