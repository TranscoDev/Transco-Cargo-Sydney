import { CostingCard, oddPrice, tvSizeLabel } from "@/components/transco/costing-card";
import { InviteCard } from "@/components/transco/invite-card";
import { HandoverTags } from "@/components/transco/handover-tags";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { CheckCircle2, Mail, PenLine, Plus, Printer, ShipIcon, UserRound, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/transco/money-input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import {
  fetchDeclaration,
  sendFormsEmail,
  type DeclarationPerson,
  type DeclarationPrintData,
} from "@/lib/transco/declaration-print";
import { finaliseWalkIn } from "@/lib/transco/api";
import { formatDate, saveBookingDetails } from "@/lib/transco/my-transco";
import { friendlyError, notify } from "@/lib/transco/notify";
import { BookingDetailsEditor } from "@/components/transco/booking-details-editor";
import { FormsCard, PrintPreviewDialog } from "@/components/transco/forms-print";
import { AirFreightCard } from "@/components/transco/air-freight-card";
import { ShipmentPicker } from "@/components/transco/shipment-picker";
import { MoveShipmentControl } from "@/components/transco/move-shipment";
import { Breadcrumbs, PageShell, StatusBadge } from "@/components/transco/page-kit";
import { formatPhone } from "@/lib/transco/phone";
import { useConversations } from "@/lib/transco/store";
import { bookingTaskAbout } from "@/lib/transco/tasks";
import { NewTaskButton, OpenTasksLine, useOpenTasksAbout } from "@/components/transco/task-kit";
import { EmailButton } from "@/components/transco/email-kit";
import { LoginLinkButton } from "@/components/transco/login-link";

/**
 * Everything staff need about one booking in one place — customer,
 * sender, receiver and boxes, as filled in the online declaration — with
 * Print at the top. Opened by clicking a booking on the Bookings page.
 * Loads from the same staff endpoint the printout uses, so what's on
 * screen is exactly what prints.
 *
 * Walk-ins (the form a customer filled on their phone at the counter)
 * also show what's inside, their insurance answer and signature, and the
 * Finalise step: staff check the boxes, add weight/CBM and finalise — which links the customer and emails their copy.
 */
export function BookingDetailsSheet({
  bookingId,
  open,
  onOpenChange,
  onAssignBl,
}: {
  bookingId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Opens the "Weights, price & BL" sheet — offered once a walk-in is finalised. */
  onAssignBl?: () => void;
}) {
  const [data, setData] = useState<DeclarationPrintData | null>(null);
  const [error, setError] = useState("");
  const [previewAll, setPreviewAll] = useState(false);
  const [editing, setEditing] = useState(false);

  const load = useCallback(() => {
    setError("");
    fetchDeclaration(bookingId)
      .then(setData)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Could not load the booking"));
  }, [bookingId]);

  // Fresh every time it opens — staff may have just changed something.
  useEffect(() => {
    if (open) load();
  }, [open, load]);

  // Every print goes through a preview first.
  const print = () => setPreviewAll(true);

  const d = data && data.bookingId === bookingId ? data : null;
  const walkIn = d?.walkIn ?? null;
  const confirm = d?.confirm ?? null;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader className="pr-6">
          <SheetTitle className="tabular-nums">{d?.bookingCode ?? "Booking"}</SheetTitle>
          <SheetDescription>
            {d ? [d.customer.name ?? d.sender?.fullName ?? "No name", d.itemsText].filter(Boolean).join(" · ") : "Loading booking details…"}
          </SheetDescription>
        </SheetHeader>

        <div className="mt-2 flex flex-col gap-5 text-sm">
          <div>
            <div className="grid grid-cols-2 gap-2">
              <Button type="button" onClick={print} disabled={!d} variant={confirm?.status === "submitted" ? "outline" : "default"}>
                <Printer className="mr-2 h-4 w-4" />
                Print forms
              </Button>
              <Button type="button" variant="outline" onClick={() => setEditing(true)} disabled={!d}>
                <PenLine className="mr-2 h-4 w-4" />
                Change details
              </Button>
            </div>
          </div>

          {error ? (
            <div className="rounded-lg bg-attention-soft p-3 text-sm">
              <p className="font-medium text-attention-foreground">{error}</p>
              <Button type="button" size="sm" variant="outline" className="mt-2 h-7" onClick={load}>
                Try again
              </Button>
            </div>
          ) : !d ? (
            <div className="flex flex-col gap-3">
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-32 w-full" />
              <Skeleton className="h-32 w-full" />
            </div>
          ) : (
            <>
              {confirm && <FinaliseSection key={`${d.bookingId}-${confirm.status}`} data={d} onDone={load} onAssignBl={onAssignBl} />}
              {d.blNumber && <SendFormsEmail data={d} onSent={load} />}
              <FormsCard key={`${d.bookingId}-${d.serviceKey}-${d.dangerousGoods?.lithium ? "li" : ""}`} bookingId={d.bookingId} />

              <BookingInfo d={d} />
            </>
          )}
        </div>
      </SheetContent>
      <BookingDetailsEditor bookingId={bookingId} open={editing} onOpenChange={setEditing} onSaved={load} />
      {previewAll && <PrintPreviewDialog bookingId={bookingId} form={{ key: "all", title: "All forms" }} onClose={() => setPreviewAll(false)} />}
    </Sheet>
  );
}

/**
 * One booking as a full page — where staff do the drop-off work: the
 * Confirm area (BL, what's inside with values, insurance, weight/CBM,
 * charges) on the left, and everything to check against (forms, send
 * email, customer, sender, receiver, shipment) on the right.
 */
export function BookingWorkspace({ bookingId }: { bookingId: string }) {
  const [data, setData] = useState<DeclarationPrintData | null>(null);
  const [error, setError] = useState("");
  const [previewAll, setPreviewAll] = useState(false);
  const [editing, setEditing] = useState(false);
  // The confirm form's box counts as staff change them → the Costing card.
  const [liveBoxes, setLiveBoxes] = useState<Record<string, number> | null>(null);

  const load = useCallback(() => {
    setError("");
    fetchDeclaration(bookingId)
      .then(setData)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Could not load the booking"));
  }, [bookingId]);

  useEffect(() => {
    load();
  }, [load]);

  const d = data && data.bookingId === bookingId ? data : null;
  const confirm = d?.confirm ?? null;
  const name = d ? d.customer.name ?? d.sender?.fullName ?? "No name" : "";
  const listed = useConversations().bookings.find((b) => b.id === bookingId);
  const bookingTasks = useOpenTasksAbout({ bookingId });

  return (
    <PageShell width="full" className="max-w-350">
      <header className="mb-5">
        <Breadcrumbs items={[{ label: "Bookings", to: "/console/bookings" }, { label: d?.bookingCode ?? "Booking" }]} />
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xl font-semibold tracking-tight text-foreground">
              <span className="tabular-nums">{d?.bookingCode ?? "Booking"}</span>
              {d?.blNumber && <span className="text-base font-semibold text-primary tabular-nums">BL {d.blNumber}</span>}
              {d && (
                <span className="text-base font-normal">
                  <HandoverTags booking={{ handover: d.handover, deliveryType: d.deliveryKey === "door" ? "door" : null, pickupNote: d.pickupNote }} />
                </span>
              )}
              {confirm &&
                (confirm.status === "finalised" ? (
                  <StatusBadge tone="success">Confirmed</StatusBadge>
                ) : (
                  <StatusBadge tone="attention">To confirm</StatusBadge>
                ))}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">{d ? [name, d.itemsText, [d.destination, d.country].filter(Boolean).join(", ")].filter(Boolean).join(" · ") : "Loading…"}</p>
            <OpenTasksLine tasks={bookingTasks} className="mt-2" />
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {listed && <NewTaskButton label="Task" variant="outline" defaultAssignTo="person" about={bookingTaskAbout(listed)} />}
            {listed && (
              <EmailButton
                about={{
                  customerId: listed.customerId || null,
                  customerName: listed.customerName || null,
                  bookingId: listed.id,
                  bookingCode: listed.bookingCode || null,
                  chatCustomerIds: listed.customerId ? [listed.customerId] : [],
                }}
              />
            )}
            {listed?.customerId && <LoginLinkButton customerId={listed.customerId} />}
            <Button type="button" variant="outline" onClick={() => setEditing(true)} disabled={!d}>
              <PenLine className="mr-2 h-4 w-4" /> Change details
            </Button>
            <Button type="button" onClick={() => setPreviewAll(true)} disabled={!d}>
              <Printer className="mr-2 h-4 w-4" /> Print forms
            </Button>
          </div>
        </div>
      </header>

      {error ? (
        <div className="rounded-lg bg-attention-soft p-4 text-sm">
          <p className="font-medium text-attention-foreground">{error}</p>
          <Button type="button" size="sm" variant="outline" className="mt-2" onClick={load}>
            Try again
          </Button>
        </div>
      ) : !d ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
          <Skeleton className="h-120 w-full" />
          <div className="flex flex-col gap-3">
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-48 w-full" />
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
          {/* Left: the work. */}
          <div className="flex min-w-0 flex-col gap-5 text-sm">
            {confirm ? (
              // Re-reads after a costing save, which fills the office-use boxes.
              <FinaliseSection key={`${d.bookingId}-${confirm.status}-${d.costing?.updatedAt ?? ""}`} data={d} onDone={load} onBoxesChange={setLiveBoxes} />
            ) : (
              <section className="rounded-lg border bg-card p-4 text-sm text-muted-foreground">
                This booking has no online declaration to confirm (it was made in the chat). Record weights, price and the BL from
                the booking's ⋯ menu on the Bookings page, and fill the printed forms by hand.
              </section>
            )}
            <CostingCard key={`${d.bookingId}-${d.costing?.updatedAt ?? "new"}`} data={d} boxes={confirm ? liveBoxes : null} onSaved={load} />
            {d.shipmentId && (
              <MoveShipmentControl
                key={`${d.shipmentId}-${d.batchNumber ?? "none"}`}
                shipmentId={d.shipmentId}
                currentBatchNumber={d.batchNumber}
                blNumber={d.blNumber}
                customerName={d.customer.name ?? d.sender?.fullName}
                onMoved={load}
              />
            )}
            {d.serviceKey === "air" && <AirFreightCard key={`${d.bookingId}-air`} data={d} onSaved={load} />}
            {d.blNumber && <SendFormsEmail data={d} onSent={load} />}
          </div>
          {/* Right: what to check against. */}
          <div className="flex flex-col gap-5 text-sm lg:sticky lg:top-4">
            <FormsCard key={`${d.bookingId}-${d.serviceKey}-${d.dangerousGoods?.lithium ? "li" : ""}`} bookingId={d.bookingId} />
            <BookingInfo d={d} />
          </div>
        </div>
      )}

      <BookingDetailsEditor bookingId={bookingId} open={editing} onOpenChange={setEditing} onSaved={load} />
      {previewAll && <PrintPreviewDialog bookingId={bookingId} form={{ key: "all", title: "All forms" }} onClose={() => setPreviewAll(false)} />}
    </PageShell>
  );
}

/** The booking's reference details: customer, declaration, sender, receiver, shipment, items, signature. */
function BookingInfo({ d }: { d: DeclarationPrintData }) {
  const walkIn = d.walkIn;
  return (
    <>
  <Section title="Customer">
    <Rows
      rows={[
        ["Name", d.customer.name ?? (walkIn?.status === "submitted" ? d.sender?.fullName : null)],
        ["Customer no.", d.customer.customerCode],
        ["Phone", d.customer.phoneNumber ? formatPhone(d.customer.phoneNumber) : null],
      ]}
    />
    {d.customer.id ? (
      <CustomerLink customerId={d.customer.id} myTransco={d.channel === "portal"} />
    ) : walkIn?.status === "submitted" ? (
      <p className="mt-2 text-xs text-muted-foreground">Linked to the customer's profile by phone number when you finalise.</p>
    ) : null}
    {walkIn?.wantsAccount && walkIn.status === "submitted" && (
      <p className="mt-2 rounded-md bg-info-soft px-2.5 py-1.5 text-xs text-info-foreground">
        🔐 They created a My Transco account on the form{walkIn.accountEmail ? ` (${walkIn.accountEmail})` : ""} — it switches on when you confirm.
      </p>
    )}
    {d.customer.id && <InviteCard bookingId={d.bookingId} phoneNumber={d.customer.phoneNumber} />}
  </Section>

  <div className="flex flex-wrap items-center gap-2">
    <span className="text-xs font-semibold text-foreground">Declaration</span>
    {walkIn ? (
      <Badge variant="secondary" className="text-xs">Filled on the customer's phone</Badge>
    ) : d.declarationSubmittedAt ? (
      <Badge variant="secondary" className="text-xs">Filled online</Badge>
    ) : (
      <Badge variant="outline" className="text-xs">Not filled online — fill in on the printout</Badge>
    )}
    {d.declarationStatus === "received" && <Badge className="text-xs">Checked</Badge>}
  </div>

  <PersonSection
    title={d.sender && !d.senderIsAccountHolder ? "Sender (someone else)" : "Sender"}
    person={d.sender}
    showId={!!d.sender?.idNumber}
  />
  <PersonSection title="Receiver" person={d.receiver} showId />

  <Section title="Shipment">
    <Rows
      rows={[
        ["Boxes", d.itemsText || d.items.map((i) => `${i.qty} × ${i.label}`).join(", ")],
        ["Service", d.service],
        ["Destination", [d.destination, d.country].filter(Boolean).join(", ")],
        ["Delivery", d.delivery],
        d.handover === "pickup"
          ? ["Home pickup", ["Customer calls Sajith to arrange", d.pickupNote].filter(Boolean).join(" · ")]
          : [walkIn ? "Came in" : "Drop-off", d.dropOff ? [d.dropOff.date ? formatDate(d.dropOff.date) : null, d.dropOff.time].filter(Boolean).join(" · ") : null],
        ["Insurance", d.insurance === null ? null : d.insurance ? "Yes — wants insurance" : "No"],
        ["BL number", d.blNumber],
        ["Customer note", d.notes],
      ]}
    />
  </Section>

  {d.contents.length > 0 && <ContentsSection contents={d.contents} />}

  {d.signature && (
    <Section title="Signed">
      <p className="text-xs font-medium text-foreground">{d.signature.name}</p>
      {d.signature.image ? (
        <img src={d.signature.image} alt={`Signature of ${d.signature.name ?? "the sender"}`} className="mt-2 h-16 w-auto rounded border bg-white p-1" />
      ) : (
        <p className="mt-1 text-xs text-muted-foreground">Not drawn — they sign the printout by pen.</p>
      )}
    </Section>
  )}
    </>
  );
}

// ---------- walk-in finalise ----------

type Dims = { l: string; w: string; h: string; kg: string };
const EMPTY_DIMS: Dims = { l: "", w: "", h: "", kg: "" };
// Weight is optional; when given, more than 0 and up to 1000 kg.
const kgOk = (s: string) => s.trim() === "" || (Number.isFinite(Number(s)) && Number(s) > 0 && Number(s) <= 1000);
// Standard box sizes (cm) → CBM, for the automatic total (agentAnswer.js BOX_SIZES).
const BOX_CBM: Record<string, number> = {
  tea_chest: (42 * 44 * 63) / 1e6,
  gift_box: (41 * 44 * 32) / 1e6,
  wine_box: (20 * 23 * 20) / 1e6,
  quarter_cbm: (83 * 50 * 52) / 1e6,
};
const dimOk = (s: string) => s.trim() !== "" && Number.isFinite(Number(s)) && Number(s) >= 1 && Number(s) <= 500;
const dimsOk = (d: Dims) => dimOk(d.l) && dimOk(d.w) && dimOk(d.h);
// Box types per destination (backend ITEM_TYPES / ITEM_LABELS).
const BOX_LABELS: Record<string, string> = {
  tea_chest: "Tea Chest", gift_box: "Gift Box", wine_box: "Wine Box", quarter_cbm: "Quarter CBM box",
  tv: "TV", general: "General cargo box", other: "Odd-size item",
};
const BOX_TYPES: Record<string, string[]> = {
  sri_lanka: ["tea_chest", "gift_box", "wine_box", "quarter_cbm", "tv", "other"],
  india: ["general", "tea_chest", "quarter_cbm", "other"],
};

type ItemRow = { category: string | null; description: string; condition: "new" | "used" | ""; qty: string; value: string };

/** "Clothing" + used → "Used clothing"; items without a condition keep their name. */
function itemName(r: ItemRow) {
  if (!r.condition) return r.description;
  return `${r.condition === "new" ? "New" : "Used"} ${r.description.charAt(0).toLowerCase()}${r.description.slice(1)}`;
}

function asText(n: number | null | undefined) {
  return typeof n === "number" ? String(n) : "";
}
function asNumber(s: string): number | null {
  const t = s.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

function FinaliseSection({
  data,
  onDone,
  onAssignBl,
  onBoxesChange,
}: {
  data: DeclarationPrintData;
  onDone: () => void;
  onAssignBl?: (() => void) | undefined;
  /** Box counts as staff change them — the Costing card follows them. */
  onBoxesChange?: ((boxes: Record<string, number>) => void) | undefined;
}) {
  const finalised = data.confirm?.status === "finalised";
  const isWalkIn = !!data.walkIn;
  const hasBl = !!data.blNumber;
  const [bl, setBl] = useState("");
  const [batch, setBatch] = useState("");
  const [weight, setWeight] = useState(asText(data.weight));
  const [cbm, setCbm] = useState(asText(data.cbm));
  // What's inside — staff value every item (the customer never enters
  // values), and can add/remove/change items when the customer does at
  // the counter.
  const [rows, setRows] = useState<ItemRow[]>(() =>
    data.contents.map((c) => ({ category: c.category ?? null, description: c.description, condition: c.condition ?? "", qty: String(c.qty), value: asText(c.value) })),
  );
  const [badRows, setBadRows] = useState<Set<number>>(() => new Set());
  // Odd-size items: the customer only gives a count — staff measure each
  // one here (L × W × H cm); saved on the booking, priced at $550 per CBM.
  const oddItem = data.items.find((i) => i.type === "other");
  const [odd, setOdd] = useState<Dims[]>(() =>
    Array.from({ length: oddItem?.qty ?? 0 }, (_, k) => {
      const m = oddItem?.dims?.[k];
      return m ? { l: String(m.l), w: String(m.w), h: String(m.h), kg: asText(m.kg) } : { ...EMPTY_DIMS };
    }),
  );
  const [badOdd, setBadOdd] = useState(false);
  // Staff can change the box list at the counter (add an odd-size item, a
  // box the customer forgot, …). Saved with the BL.
  const boxTypes = BOX_TYPES[data.countryKey ?? ""] ?? [];
  const [boxes, setBoxes] = useState<Record<string, number>>(() => Object.fromEntries(data.items.map((i) => [i.type, i.qty])));
  const setBoxQty = (type: string, qty: number) => {
    const n = Math.max(0, Math.min(30, qty));
    setBoxes((b) => ({ ...b, [type]: n }));
    if (type === "other") setOdd((s) => Array.from({ length: n }, (_, k) => s[k] ?? { ...EMPTY_DIMS }));
  };

  // Sea Freight is charged by size (CBM), Air Freight by weight (kg) — each
  // filled in automatically from the boxes until staff type their own.
  const isAir = data.serviceKey === "air";
  const autoCbm = useMemo(() => {
    let t = 0;
    for (const [type, qty] of Object.entries(boxes)) t += (BOX_CBM[type] ?? 0) * qty;
    for (const d of odd) if (dimsOk(d)) t += (Number(d.l) * Number(d.w) * Number(d.h)) / 1e6;
    return t > 0 ? String(Math.round(t * 1000) / 1000) : "";
  }, [boxes, odd]);
  const autoKg = useMemo(() => {
    const t = odd.reduce((s, d) => s + (d.kg.trim() && kgOk(d.kg) ? Number(d.kg) : 0), 0);
    return t > 0 ? String(Math.round(t * 10) / 10) : "";
  }, [odd]);
  // Already saved → keep it; otherwise follow the automatic total.
  const [cbmTyped, setCbmTyped] = useState(typeof data.cbm === "number");
  const [kgTyped, setKgTyped] = useState(typeof data.weight === "number");
  useEffect(() => {
    if (!cbmTyped) setCbm(autoCbm);
  }, [autoCbm, cbmTyped]);
  useEffect(() => {
    if (!kgTyped) setWeight(autoKg);
  }, [autoKg, kgTyped]);
  const unsizedBoxes = Object.entries(boxes).some(([type, qty]) => qty > 0 && BOX_CBM[type] === undefined && type !== "other");
  useEffect(() => {
    onBoxesChange?.(boxes);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boxes]);
  const shownBoxes = Object.keys(boxes).filter((t) => (boxes[t] ?? 0) > 0 || data.items.some((i) => i.type === t));
  const boxesChanged = Object.entries(boxes).some(([t, q]) => q !== (data.items.find((i) => i.type === t)?.qty ?? 0));
  const [insurance, setInsurance] = useState<boolean | null>(data.insurance);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const valueTotal = rows.reduce((s, r) => {
    const v = asNumber(r.value);
    return s + (v !== null && !Number.isNaN(v) ? v : 0);
  }, 0);
  const updateRow = (i: number, patch: Partial<ItemRow>) => {
    // Renaming an item or changing new/used makes it a plain item (only
    // "others" keeps its category, as its description is free text).
    const plain = ("description" in patch || "condition" in patch);
    setRows((s) => s.map((r, j) => (j === i ? { ...r, ...patch, ...(plain && r.category !== "others" ? { category: null } : {}) } : r)));
    if (badRows.has(i)) setBadRows((s) => new Set([...s].filter((j) => j !== i)));
  };

  const submit = async () => {
    setFormError("");
    const blNumber = bl.trim();
    if (!hasBl && !blNumber) {
      setFormError("Enter the BL number — the declaration is confirmed once its BL is assigned.");
      return;
    }
    if (blNumber && !/^[A-Za-z0-9-]{1,32}$/.test(blNumber)) {
      setFormError("The BL number can only have letters, numbers and hyphens.");
      return;
    }
    const batchNumber = batch.trim() === "" ? null : Number(batch);
    if (batchNumber !== null && (!Number.isInteger(batchNumber) || batchNumber < 1)) {
      setFormError("The shipment number must be a whole number, e.g. 57.");
      return;
    }
    if (!rows.length) {
      setFormError("Add at least one item that is inside the boxes.");
      return;
    }
    const bad = new Set<number>();
    const contents = rows.map((r, i) => {
      const qty = Number(r.qty);
      const value = asNumber(r.value);
      if (r.description.trim().length < 2 || !Number.isInteger(qty) || qty < 1 || qty > 999 || value === null || Number.isNaN(value)) bad.add(i);
      return { ...(r.category ? { category: r.category } : {}), description: r.description.trim(), condition: r.condition || null, qty, value: value ?? 0 };
    });
    setBadRows(bad);
    if (bad.size) {
      setFormError(`Check the item${bad.size === 1 ? "" : "s"} marked in red — each needs a description, how many, and a value (0 is fine).`);
      return;
    }
    const oddStarted = odd.some((d) => d.l.trim() || d.w.trim() || d.h.trim() || d.kg.trim());
    const oddDims = odd.map((d) => ({
      l: Math.round(Number(d.l)),
      w: Math.round(Number(d.w)),
      h: Math.round(Number(d.h)),
      ...(d.kg.trim() ? { kg: Math.round(Number(d.kg) * 10) / 10 } : {}),
    }));
    if (oddStarted && !odd.every(dimsOk)) {
      setBadOdd(true);
      setFormError("Enter the length, width and height (1–500 cm) of every odd-size item, or leave them all empty.");
      return;
    }
    if (!odd.every((d) => kgOk(d.kg))) {
      setBadOdd(true);
      setFormError("Each odd-size item's weight must be a number of kg (up to 1000), or leave it empty.");
      return;
    }
    setBadOdd(false);
    const oddChanged = oddStarted && JSON.stringify(oddDims) !== JSON.stringify(oddItem?.dims ?? []);
    if (boxesChanged && !Object.values(boxes).some((q) => q > 0)) {
      setFormError("Keep at least one box.");
      return;
    }
    const values = { weight: asNumber(weight), cbm: asNumber(cbm) };
    if (Object.values(values).some((v) => Number.isNaN(v))) {
      setFormError("Numbers only, please (0 or more).");
      return;
    }
    setSaving(true);
    try {
      if (oddChanged || boxesChanged) {
        await saveBookingDetails(data.bookingId, {
          items: Object.entries(boxes)
            .filter(([, qty]) => qty > 0)
            .map(([type, qty]) => {
              const before = data.items.find((i) => i.type === type);
              // TV sizes only while the count matches; odd-size dims when all measured.
              const sizes = before?.sizes && before.sizes.length === qty ? { sizes: before.sizes } : {};
              const dims = type === "other" && oddStarted ? { dims: oddDims } : {};
              return { type, qty, ...sizes, ...dims };
            }),
        });
      }
      const result = await finaliseWalkIn(data.bookingId, {
        ...(blNumber ? { hblNumber: blNumber, batchNumber } : {}),
        contents,
        ...(insurance !== null ? { insurance } : {}),
        weight: values.weight,
        cbm: values.cbm,
      });
      notify.success(
        finalised ? "Saved" : `BL ${result.hblNumber ?? ""} assigned — declaration confirmed`,
        finalised ? undefined : isWalkIn ? "Linked to the customer's My Transco account. Use “Send email” to send the forms to the office." : "Use “Send email” to send the forms to the office.",
      );
      onDone();
    } catch (err) {
      setFormError(friendlyError(err, "Could not finalise. Please try again."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className={finalised ? "@container rounded-lg border bg-panel p-3" : "@container rounded-lg border-2 border-primary/40 bg-card p-3"}>
      {finalised ? (
        <div className="mb-3 flex items-start gap-2">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success-foreground" aria-hidden />
          <div>
            <p className="text-sm font-semibold text-foreground">
              Confirmed{data.blNumber ? <> · BL <span className="tabular-nums">{data.blNumber}</span></> : null}
            </p>
            <p className="text-xs text-muted-foreground">
              {[data.confirm?.finalisedAt ? formatDate(data.confirm.finalisedAt) : null, data.confirm?.finalisedBy ? `by ${data.confirm.finalisedBy}` : null].filter(Boolean).join(" ")}
            </p>
          </div>
        </div>
      ) : (
        <div className="mb-3">
          <p className="text-sm font-semibold text-foreground">{isWalkIn ? "Confirm this walk-in" : "Confirm the drop-off"}</p>
          <p className="text-xs text-muted-foreground">
            {isWalkIn
              ? "Check the boxes with the customer, value each item, then assign the BL number — that confirms the declaration and sets up their My Transco account."
              : "The customer filled the declaration when booking. Check the boxes, value each item, then assign the BL number."}
          </p>
        </div>
      )}

      {hasBl ? (
        <p className="mb-3 text-xs text-muted-foreground">To change the BL or shipment number, use “Weights, price &amp; BL” on the booking.</p>
      ) : (
        <div className="mb-4 grid grid-cols-1 gap-3 @sm:grid-cols-[1fr_11rem]">
          <Field id="fin-bl" label="BL number" value={bl} onChange={setBl} inputMode="text" hint="Required — the customer's main reference." />
          <div className="flex flex-col gap-1">
            <Label htmlFor="fin-batch" className="text-xs">Shipment</Label>
            <ShipmentPicker id="fin-batch" value={batch} onChange={setBatch} className="h-9 w-full rounded-md border border-input bg-card px-2 text-sm text-foreground" />
          </div>
        </div>
      )}

      {(data.items.length > 0 || boxTypes.length > 0) && (
        <div className="mb-4">
          <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Boxes</p>
          <ul className="divide-y rounded-md border bg-card text-sm">
            {shownBoxes.map((type) => {
              const qty = boxes[type] ?? 0;
              const before = data.items.find((i) => i.type === type);
              const label = BOX_LABELS[type] ?? before?.label ?? type;
              return (
              <li key={type} className={`px-2.5 py-1.5 ${qty === 0 ? "opacity-60" : ""}`}>
                <div className="flex items-center justify-between gap-2">
                  <span>
                    <span className="font-medium text-foreground">{label}</span>
                    {type === "tv" && before?.sizes?.length && before.sizes.length === qty ? (
                      <span className="text-muted-foreground"> · {before.sizes.map(tvSizeLabel).join(", ")}</span>
                    ) : null}
                  </span>
                  {boxTypes.includes(type) ? (
                    <span className="flex items-center gap-1">
                      <Button type="button" variant="outline" size="icon" className="h-7 w-7" aria-label={`One less ${label}`} disabled={qty === 0} onClick={() => setBoxQty(type, qty - 1)}>
                        −
                      </Button>
                      <span className="w-6 text-center font-semibold tabular-nums">{qty}</span>
                      <Button type="button" variant="outline" size="icon" className="h-7 w-7" aria-label={`One more ${label}`} disabled={qty >= 30} onClick={() => setBoxQty(type, qty + 1)}>
                        +
                      </Button>
                    </span>
                  ) : (
                    <span className="font-semibold tabular-nums">× {qty}</span>
                  )}
                </div>
                {type === "other" && qty > 0 && (
                  <div className="mt-1.5 flex flex-col gap-1.5">
                    <p className="text-xs text-muted-foreground">Measure each item (L × W × H cm) and weigh it (kg) — $550 per CBM. Saved when you confirm.</p>
                    {odd.map((d, k) => {
                      const cbm = dimsOk(d) ? (Number(d.l) * Number(d.w) * Number(d.h)) / 1e6 : null;
                      return (
                        <div key={k} className="flex flex-wrap items-center gap-1.5">
                          <span className="w-14 text-xs text-muted-foreground">Item {k + 1}</span>
                          {(["l", "w", "h"] as const).map((key) => (
                            <Input
                              key={key}
                              aria-label={`Odd-size item ${k + 1} ${{ l: "length", w: "width", h: "height" }[key]} cm`}
                              placeholder={{ l: "L", w: "W", h: "H" }[key]}
                              inputMode="decimal"
                              value={d[key]}
                              aria-invalid={(badOdd && !dimOk(d[key])) || undefined}
                              onChange={(e) => setOdd((s) => s.map((x, j) => (j === k ? { ...x, [key]: e.target.value } : x)))}
                              className="h-8 w-16 px-1.5 text-center text-xs tabular-nums"
                            />
                          ))}
                          <Input
                            aria-label={`Odd-size item ${k + 1} weight kg`}
                            placeholder="kg"
                            inputMode="decimal"
                            value={d.kg}
                            aria-invalid={(badOdd && !kgOk(d.kg)) || undefined}
                            onChange={(e) => setOdd((s) => s.map((x, j) => (j === k ? { ...x, kg: e.target.value } : x)))}
                            className="h-8 w-16 px-1.5 text-center text-xs tabular-nums"
                          />
                          <span className="text-xs tabular-nums text-muted-foreground">
                            {cbm !== null ? `${cbm.toFixed(3)} CBM · $${oddPrice(Number(d.l), Number(d.w), Number(d.h))}` : "cm · kg"}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </li>
              );
            })}
            {boxTypes.some((t) => !shownBoxes.includes(t)) && (
              <li className="px-2.5 py-1.5">
                <select
                  aria-label="Add a box"
                  value=""
                  onChange={(e) => e.target.value && setBoxQty(e.target.value, 1)}
                  className="h-8 rounded-md border border-input bg-card px-1.5 text-xs font-medium text-primary"
                >
                  <option value="">+ Add box…</option>
                  {boxTypes.filter((t) => !shownBoxes.includes(t)).map((t) => (
                    <option key={t} value={t}>
                      {BOX_LABELS[t]}
                    </option>
                  ))}
                </select>
              </li>
            )}
          </ul>
          {boxesChanged && <p className="mt-1 text-xs text-muted-foreground">Box changes are saved when you confirm.</p>}
        </div>
      )}

      <div className="mb-4">
        <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">What's inside · value of each item ($) required</p>
        <ul className="divide-y rounded-md border bg-card">
          {rows.map((r, i) => {
            const bad = badRows.has(i);
            return (
              <li key={i} className={`grid grid-cols-[3.5rem_minmax(0,1fr)_1.75rem] items-center gap-1.5 px-2 py-1.5 @lg:grid-cols-[minmax(0,1fr)_3.5rem_5rem_1.75rem] ${bad ? "bg-attention-soft/40" : ""}`}>
                {/* New/used is part of the name ("Used clothing") — the customer already chose it. */}
                <Input
                  aria-label={`Item ${i + 1}`}
                  value={itemName(r)}
                  placeholder="Item"
                  onChange={(e) => updateRow(i, { description: e.target.value, condition: "" })}
                  className="col-span-full h-8 text-xs @lg:col-span-1"
                />
                <Input
                  aria-label={`Item ${i + 1}: how many`}
                  value={r.qty}
                  inputMode="numeric"
                  onChange={(e) => updateRow(i, { qty: e.target.value })}
                  className="h-8 px-1.5 text-center text-xs tabular-nums"
                />
                <MoneyInput
                  aria-label={`Item ${i + 1}: value in dollars`}
                  value={r.value}
                  aria-invalid={bad || undefined}
                  onChange={(e) => updateRow(i, { value: e.target.value })}
                  className="h-8 px-1.5 text-right text-xs tabular-nums"
                />
                <button
                  type="button"
                  aria-label={`Remove item ${i + 1}`}
                  onClick={() => {
                    setRows((s) => s.filter((_, j) => j !== i));
                    setBadRows(new Set());
                  }}
                  className="grid h-7 w-7 place-items-center rounded-md text-muted-foreground hover:bg-secondary hover:text-attention-foreground"
                >
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              </li>
            );
          })}
          <li className="flex items-center justify-between gap-2 px-2.5 py-1.5">
            <button
              type="button"
              onClick={() => setRows((s) => [...s, { category: null, description: "", condition: "", qty: "1", value: "" }])}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden /> Add item
            </button>
            <span className="text-xs font-semibold tabular-nums text-foreground">Total value ${Math.round(valueTotal * 100) / 100}</span>
          </li>
        </ul>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold text-foreground">Insurance wanted?</span>
        {([true, false] as const).map((v) => (
          <button
            key={String(v)}
            type="button"
            onClick={() => setInsurance(v)}
            aria-pressed={insurance === v}
            className={`rounded-md border px-3 py-1 font-medium ${insurance === v ? "border-primary bg-primary/10 text-foreground" : "border-input text-muted-foreground hover:text-foreground"}`}
          >
            {v ? "Yes" : "No"}
          </button>
        ))}
        {insurance === true && <span className="text-muted-foreground">Customer gets cover from Midas Insurance Brokers (1300 664 272, midas.net.au) — Transco doesn't insure. Questions: Supun on 03 9357 7228.</span>}
      </div>

      <div className="grid grid-cols-2 gap-3 @2xl:grid-cols-4">
        {/* Air is charged by weight, Sea by size. Emptying a box brings back the automatic total. */}
        {isAir ? (
          <Field
            id="fin-weight"
            label="Total weight (kg)"
            value={weight}
            onChange={(v) => {
              setWeight(v);
              setKgTyped(v.trim() !== "");
            }}
            hint={kgTyped ? undefined : autoKg ? "Added up from the weighed items — include every box" : "Weigh the boxes and enter the total"}
          />
        ) : (
          <Field
            id="fin-cbm"
            label="Total CBM"
            value={cbm}
            onChange={(v) => {
              setCbm(v);
              setCbmTyped(v.trim() !== "");
            }}
            hint={cbmTyped ? undefined : autoCbm ? `Worked out from the box sizes${unsizedBoxes ? " — TVs not included" : ""}` : undefined}
          />
        )}
      </div>

      {formError && <p className="mt-3 text-xs font-medium text-attention-foreground">{formError}</p>}

      {/* Phones: the button stays at the bottom of the screen while scrolling the form. */}
      <div className="sticky bottom-0 z-10 -mx-3 mt-4 flex flex-wrap gap-2 border-t bg-card/95 px-3 py-2 backdrop-blur md:static md:mx-0 md:border-0 md:bg-transparent md:p-0 md:backdrop-blur-none">
        <Button type="button" onClick={submit} disabled={saving} className="h-11 flex-1 md:h-9">
          {saving ? "Saving…" : finalised ? "Save changes" : "Assign BL & confirm"}
        </Button>
        {finalised && !hasBl && onAssignBl && (
          <Button type="button" variant="outline" onClick={onAssignBl}>
            <ShipIcon className="mr-1.5 h-4 w-4" aria-hidden /> Assign BL
          </Button>
        )}
      </div>
    </section>
  );
}

/** "Send email" — the filled forms to the office inbox, once the BL is assigned. */
function SendFormsEmail({ data, onSent }: { data: DeclarationPrintData; onSent: () => void }) {
  const [sending, setSending] = useState(false);
  const last = data.formEmails[data.formEmails.length - 1];
  const send = async () => {
    setSending(true);
    try {
      const r = await sendFormsEmail(data.bookingId);
      notify.success("Forms emailed to the office", r.to ? `Sent to ${r.to} with the forms attached.` : undefined);
      onSent();
    } catch (err) {
      notify.error("Couldn't send the email", friendlyError(err, "Please try again."));
    } finally {
      setSending(false);
    }
  };
  return (
    <section className="rounded-lg border bg-panel p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">Email the forms to the office</p>
          <p className="text-xs text-muted-foreground">
            {last
              ? `Last sent ${formatDate(last.at)}${last.by ? ` by ${last.by}` : ""}${data.formEmails.length > 1 ? ` · sent ${data.formEmails.length} times` : ""}`
              : "Sends every filled form (PDFs) to the office inbox. Never to the customer."}
          </p>
        </div>
        <Button type="button" variant={last ? "outline" : "default"} onClick={send} disabled={sending}>
          <Mail className="mr-2 h-4 w-4" aria-hidden />
          {sending ? "Sending…" : last ? "Send again" : "Send email"}
        </Button>
      </div>
    </section>
  );
}

function Field({
  id,
  label,
  value,
  onChange,
  placeholder,
  hint,
  inputMode = "decimal",
  money = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string | undefined;
  hint?: string | undefined;
  inputMode?: "decimal" | "text";
  money?: boolean;
}) {
  const Box = money ? MoneyInput : Input;
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <Box id={id} value={value} placeholder={placeholder} inputMode={inputMode} onChange={(e) => onChange(e.target.value)} className="h-9 tabular-nums" />
      {hint && <span className="text-[11px] text-muted-foreground">{hint}</span>}
    </div>
  );
}

function ContentsSection({ contents }: { contents: DeclarationPrintData["contents"] }) {
  const total = contents.reduce((s, c) => s + (c.value || 0), 0);
  const allValued = contents.every((c) => typeof c.value === "number");
  return (
    <Section title={`What's inside · ${contents.length} item${contents.length === 1 ? "" : "s"}`}>
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="pb-1 font-medium">Item</th>
            <th className="pb-1 text-center font-medium">Qty</th>
            <th className="pb-1 text-right font-medium">Value</th>
          </tr>
        </thead>
        <tbody>
          {contents.map((c, i) => (
            <tr key={i} className="border-t">
              <td className="py-1 pr-2 font-medium text-foreground">
                {itemName({ category: null, description: c.description, condition: c.condition === "new" || c.condition === "used" ? c.condition : "", qty: "", value: "" })}
              </td>
              <td className="py-1 text-center tabular-nums">{c.qty}</td>
              <td className="py-1 text-right tabular-nums">{typeof c.value === "number" ? `${c.value}` : "—"}</td>
            </tr>
          ))}
          <tr className="border-t font-semibold text-foreground">
            <td className="pt-1">Total value</td>
            <td />
            <td className="pt-1 text-right tabular-nums">{allValued ? `${Math.round(total * 100) / 100}` : "Staff add values at Confirm"}</td>
          </tr>
        </tbody>
      </table>
    </Section>
  );
}

function CustomerLink({ customerId, myTransco }: { customerId: string; myTransco: boolean }) {
  const className = "mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline";
  return myTransco ? (
    <Link to="/console/my-transco/$customerId" params={{ customerId }} className={className}>
      <UserRound className="h-3.5 w-3.5" /> Open customer profile →
    </Link>
  ) : (
    <Link to="/console/customers/$customerId" params={{ customerId }} className={className}>
      <UserRound className="h-3.5 w-3.5" /> Open customer profile →
    </Link>
  );
}

function PersonSection({ title, person, showId = false }: { title: string; person: DeclarationPerson | null; showId?: boolean }) {
  return (
    <Section title={title}>
      {person ? (
        <Rows
          rows={[
            ["Full name", person.fullName],
            ["Address", [person.address, person.town].filter(Boolean).join(", ")],
            ["Mobile", formatPhone(person.mobile)],
            ...(person.homePhone ? ([["Home phone", person.homePhone]] as [string, string | null][]) : []),
            ["Email", person.email],
            ...(showId ? ([["Passport / NIC", person.idNumber ?? null]] as [string, string | null][]) : []),
          ]}
        />
      ) : (
        <p className="text-xs text-muted-foreground">Not given online — the customer fills this in on the printed form.</p>
      )}
    </Section>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border bg-panel p-3">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function Rows({ rows }: { rows: [string, string | null | undefined][] }) {
  return (
    <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1.5 text-xs">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="min-w-0 break-words font-medium text-foreground">{v || "—"}</dd>
        </div>
      ))}
    </dl>
  );
}
