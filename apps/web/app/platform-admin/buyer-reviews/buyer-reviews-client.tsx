"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2Icon, Loader2Icon, XCircleIcon } from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import { toast } from "sonner";
import { CrmListShell } from "@/app/components/crm/crm-list-shell";
import { DataTable } from "@/app/components/workspace/data-table";
import tableStyles from "@/app/components/ui/data-table.module.css";
import { Badge } from "@/app/components/platform-admin/ui/badge";
import { Button } from "@/app/components/platform-admin/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/app/components/platform-admin/ui/dialog";
import { Input } from "@/app/components/platform-admin/ui/input";
import { Label } from "@/app/components/platform-admin/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/app/components/platform-admin/ui/select";
import { reviewBuyerRequest } from "./actions";
import type { BuyerReviewListItem, BuyerReviewStatus } from "./types";

type Decision = "approved" | "rejected";
type Filter = BuyerReviewStatus | "all";

const ORDER_SIZES: Record<string, string> = {
  under_400kwh: "Under 400 kWh",
  "400kwh_2mwh": "400 kWh to 2 MWh",
  "2_10mwh": "2 to 10 MWh",
  "10mwh_plus": "10 MWh+",
};
const USE_CASES: Record<string, string> = {
  energy_storage: "Energy storage",
  second_life: "Second life",
  resale: "Resale",
  recycling: "Recycling",
};

export function orderSizeLabel(value: string | null): string {
  return value ? (ORDER_SIZES[value] ?? value) : "Not given";
}
export function useCaseLabel(value: string | null): string {
  return value ? (USE_CASES[value] ?? value) : "Not given";
}

function formatDate(value: string | null): string {
  if (!value) return "—";
  return new Date(value).toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function statusBadge(status: BuyerReviewStatus) {
  if (status === "approved") return <Badge>Approved</Badge>;
  if (status === "rejected") return <Badge variant="destructive">Rejected</Badge>;
  return <Badge variant="outline">Pending</Badge>;
}

const muted = { color: "var(--color-text-muted)" } as const;

export function BuyerReviewsClient({ reviews }: { reviews: BuyerReviewListItem[] }) {
  const router = useRouter();
  const [filter, setFilter] = useState<Filter>("pending");
  const [selected, setSelected] = useState<BuyerReviewListItem | null>(null);
  const [reviewerName, setReviewerName] = useState("");
  const [isPending, startTransition] = useTransition();

  const filtered = useMemo(
    () => reviews.filter((review) => filter === "all" || review.status === filter),
    [filter, reviews],
  );
  const pendingCount = reviews.filter((review) => review.status === "pending").length;

  const decide = (decision: Decision) => {
    if (!selected) return;
    startTransition(async () => {
      const result = await reviewBuyerRequest({
        requestId: selected.id,
        decision,
        reviewerName,
      });
      if (!result.success) {
        toast.error(decision === "approved" ? "Approval failed" : "Rejection failed", {
          description: result.error,
        });
        return;
      }
      if (decision === "approved" && result.emailSent === false) {
        toast.warning("Approved, but the confirmation email failed", {
          description: result.emailError,
        });
      } else {
        toast.success(
          decision === "approved" ? "Buyer approved for trade lots" : "Application rejected",
          {
            description:
              decision === "approved"
                ? `${selected.accountName} can see trade lots in full. A confirmation email was sent.`
                : `${selected.accountName} stays outside the buyer network.`,
          },
        );
      }
      setSelected(null);
      router.refresh();
    });
  };

  const columns = useMemo<ColumnDef<BuyerReviewListItem>[]>(() => [
    {
      id: "buyer",
      accessorFn: (r) => [r.accountName, r.companyName, r.companyNumber, r.applicantName, r.applicantEmail].filter(Boolean).join(" "),
      header: "Buyer",
      cell: ({ row }) => (
        <div>
          <div className="font-medium">{row.original.accountName}</div>
          <div className="text-xs" style={muted}>
            {[row.original.applicantName, row.original.applicantEmail].filter(Boolean).join(" · ") || row.original.accountId}
          </div>
        </div>
      ),
      size: 280,
    },
    {
      id: "company",
      accessorFn: (r) => `${r.companyNumber ?? ""} ${r.phone ?? ""}`,
      header: "Company no. / phone",
      cell: ({ row }) => (
        <div className="text-sm">
          <div>{row.original.companyNumber ?? "No number"}</div>
          <div className="text-xs" style={muted}>{row.original.phone ?? "No phone"}</div>
        </div>
      ),
      size: 170,
    },
    {
      id: "order",
      accessorFn: (r) => `${orderSizeLabel(r.orderSize)} ${useCaseLabel(r.useCase)}`,
      header: "Order size / use",
      cell: ({ row }) => (
        <div className="text-sm">
          <div>{orderSizeLabel(row.original.orderSize)}</div>
          <div className="text-xs" style={muted}>{useCaseLabel(row.original.useCase)}</div>
        </div>
      ),
      size: 190,
    },
    {
      accessorKey: "message",
      header: "Message",
      cell: ({ row }) => (
        <div className="max-w-xs truncate text-xs" style={muted} title={row.original.message ?? undefined}>
          {row.original.message ?? "—"}
        </div>
      ),
      size: 260,
    },
    { accessorKey: "createdAt", header: "Applied", cell: ({ getValue }) => formatDate(String(getValue())), size: 170 },
    {
      accessorKey: "status",
      header: "Status",
      cell: ({ row }) => (
        <div>
          {statusBadge(row.original.status)}
          {row.original.reviewedBy ? (
            <div className="mt-1 text-xs" style={muted}>
              {row.original.reviewedBy} · {formatDate(row.original.reviewedAt)}
            </div>
          ) : null}
        </div>
      ),
      size: 190,
    },
    {
      id: "review",
      header: "",
      cell: ({ row }) => row.original.status === "pending" ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            setSelected(row.original);
            setReviewerName("");
          }}
        >
          Review
        </Button>
      ) : null,
      size: 90,
      enableSorting: false,
      enableHiding: false,
    },
  ], []);

  return (
    <>
      <CrmListShell title="Buyer reviews" count={pendingCount}>
        <div className={`bulk-trades ${tableStyles.surface} h-full min-h-0`}>
          <DataTable
            columns={columns}
            data={filtered}
            enableGlobalFilter
            searchPlaceholder="Search buyer applications..."
            enableSorting
            enableRowSelection
            getRowId={(review) => review.id}
            pageSize={50}
            toolbarExtra={(
              <Select value={filter} onValueChange={(value) => setFilter(value as Filter)}>
                <SelectTrigger className="h-8 w-36 text-xs" aria-label="Filter by application status">
                  <SelectValue placeholder="Status" />
                </SelectTrigger>
                <SelectContent className={`bulk-trades ${tableStyles.menu}`}>
                  <SelectItem value="pending">Pending</SelectItem>
                  <SelectItem value="approved">Approved</SelectItem>
                  <SelectItem value="rejected">Rejected</SelectItem>
                  <SelectItem value="all">All statuses</SelectItem>
                </SelectContent>
              </Select>
            )}
          />
        </div>
      </CrmListShell>

      <Dialog open={Boolean(selected)} onOpenChange={(open) => !open && setSelected(null)}>
        <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Review buyer application</DialogTitle>
            <DialogDescription>
              Approving gives the whole account full access to trade lots (buyer network listings) and emails the applicant a confirmation. Rejecting leaves it on the teaser view.
            </DialogDescription>
          </DialogHeader>
          {selected ? (
            <div className="rounded-2xl border p-4" style={{ borderColor: "var(--color-border)", background: "var(--color-surface)" }}>
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold">{selected.accountName}</div>
                  <div className="mt-1 text-xs" style={muted}>
                    {[selected.applicantName, selected.applicantEmail].filter(Boolean).join(" · ") || selected.accountId}
                  </div>
                </div>
                {statusBadge(selected.status)}
              </div>
              <div className="mt-4 grid gap-3 border-t pt-4 sm:grid-cols-2" style={{ borderColor: "var(--color-border)" }}>
                <Field label="Company number" value={selected.companyNumber ?? "Not given"} />
                <Field label="Phone" value={selected.phone ?? "Not given"} />
                <Field label="Order size" value={orderSizeLabel(selected.orderSize)} />
                <Field label="Use" value={useCaseLabel(selected.useCase)} />
              </div>
              {selected.message ? (
                <p className="mt-4 whitespace-pre-wrap border-t pt-4 text-xs leading-5" style={{ borderColor: "var(--color-border)", ...muted }}>
                  {selected.message}
                </p>
              ) : null}
            </div>
          ) : null}
          <div className="space-y-2">
            <Label htmlFor="buyer-reviewer-name">Operator name</Label>
            <Input
              id="buyer-reviewer-name"
              value={reviewerName}
              onChange={(event) => setReviewerName(event.target.value)}
              placeholder="Your full name"
              autoComplete="name"
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setSelected(null)} disabled={isPending}>
              Cancel
            </Button>
            <Button type="button" variant="destructive" onClick={() => decide("rejected")} disabled={isPending}>
              <XCircleIcon className="size-4" />
              Reject
            </Button>
            <Button type="button" onClick={() => decide("approved")} disabled={isPending}>
              {isPending ? <Loader2Icon className="animate-spin" /> : <CheckCircle2Icon className="size-4" />}
              Approve
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[11px] font-medium" style={muted}>{label}</div>
      <div className="mt-1 text-sm">{value}</div>
    </div>
  );
}
