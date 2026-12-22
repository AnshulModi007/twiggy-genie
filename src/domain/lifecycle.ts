// Order lifecycle PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED.
// The simulator is a pure function of placed_at and the clock, so status survives restarts and works on
// serverless hosts with no background worker. SIM_SPEED compresses time for demos.

export const ORDER_STAGES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export type OrderStage = (typeof ORDER_STAGES)[number];
export type OrderStatus = OrderStage | 'SCHEDULED' | 'CANCELLED';

/** Simulated minutes after placement at which each stage is reached. Delivery lands at prep + travel = the quoted ETA. */
export function stageOffsets(prepMinutes: number, travelMinutes: number): Record<OrderStage, number> {
  const pickup = Math.max(3, prepMinutes);
  return { PLACED: 0, ACCEPTED: 1, PREPARING: 2, OUT_FOR_DELIVERY: pickup, DELIVERED: pickup + travelMinutes };
}

export interface Progress {
  status: OrderStatus;
  timeline: { status: OrderStatus; at: string; reached: boolean }[];
  eta_minutes_remaining: number | null;
  estimated_delivery_at: string | null;
  cancellable: boolean;
}

export function orderProgress(
  o: { placedAt: Date; prepMinutes: number; travelMinutes: number; cancelledAt?: Date | null; scheduledFor?: Date | null },
  now: Date,
  simSpeed: number,
): Progress {
  const msPerMin = 60_000 / Math.max(simSpeed, 0.001);
  const offsets = stageOffsets(o.prepMinutes, o.travelMinutes);
  const cutoff = o.cancelledAt ?? now;
  // A scheduled order starts late enough that it lands at the chosen time; until then it is SCHEDULED.
  const start = o.scheduledFor ? new Date(Math.max(o.placedAt.getTime(), o.scheduledFor.getTime() - offsets.DELIVERED * msPerMin)) : o.placedAt;
  const timeline: Progress['timeline'] = ORDER_STAGES.map((s) => {
    const at = new Date(start.getTime() + offsets[s] * msPerMin);
    return { status: s, at: at.toISOString(), reached: at.getTime() <= cutoff.getTime() };
  });
  if (o.scheduledFor) timeline.unshift({ status: 'SCHEDULED', at: o.placedAt.toISOString(), reached: true });
  const deliveredAt = new Date(timeline[timeline.length - 1].at);
  if (o.cancelledAt) {
    timeline.push({ status: 'CANCELLED', at: o.cancelledAt.toISOString(), reached: true });
    return { status: 'CANCELLED', timeline, eta_minutes_remaining: null, estimated_delivery_at: null, cancellable: false };
  }
  const reached = timeline.filter((t) => t.reached);
  const status = reached[reached.length - 1].status as OrderStage | 'SCHEDULED';
  const delivered = status === 'DELIVERED';
  return {
    status,
    timeline,
    eta_minutes_remaining: delivered ? 0 : Math.max(1, Math.ceil((deliveredAt.getTime() - now.getTime()) / msPerMin)),
    estimated_delivery_at: deliveredAt.toISOString(),
    // Once a rider has the food it can no longer be cancelled.
    cancellable: status === 'SCHEDULED' || status === 'PLACED' || status === 'ACCEPTED' || status === 'PREPARING',
  };
}
