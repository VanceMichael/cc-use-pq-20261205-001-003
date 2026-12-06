export type Role = 'desk' | 'fitter' | 'stock' | 'cutter' | 'inspector' | 'cashier' | 'manager';

export interface Actor {
  id: string;
  role: Role;
  location: string;
}

export interface Context {
  actor: Actor;
  at: number;
  request: string;
}

export type PartKind = 'body' | 'sleeves' | 'lining' | 'trim';
export type Axis = 'chest' | 'waist' | 'length' | 'arm';
export type SlotType = 'measure' | 'fitting' | 'collection';
export type Channel = 'counter' | 'local-courier';

export interface Profile {
  id: string;
  customer: string;
  by: string;
  at: number;
  units: 'mm';
  dimensions: Record<Axis, number>;
  posture: string | null;
  previous: string | null;
}

export interface PatternPart {
  code: string;
  kind: PartKind;
  axis: Axis;
  minimum: number;
  maximum: number;
  allowance: number;
  increment: number;
  baseLength: number;
  clothClass: string;
  shadeGroup: string | null;
}

export interface Pattern {
  id: string;
  family: string;
  revision: number;
  currency: string;
  labour: number;
  depositBps: number;
  fittings: number;
  preparationMinutes: number;
  collectionMinutes: number;
  buildMinutes: number;
  maxGarments: number;
  parts: PatternPart[];
  retired: boolean;
}

export interface Roll {
  id: string;
  location: string;
  clothClass: string;
  shade: string;
  unitPrice: number;
  length: number;
  blocks: Array<{start: number; end: number; reason: string}>;
  state: 'available' | 'hold' | 'retired';
  checkedAt: number;
}

export interface Need {
  part: string;
  kind: PartKind;
  clothClass: string;
  shadeGroup: string | null;
  length: number;
  measurement: number;
}

export interface Piece {
  id: string;
  quote: string;
  garment: number;
  part: string;
  roll: string;
  start: number;
  end: number;
  unitPrice: number;
  state: 'expected' | 'held' | 'reserved' | 'cut' | 'released';
  via: string | null;
  cutAt: number | null;
}

export type TransferSegmentState = 'locked' | 'in-transit' | 'received' | 'refused';

export interface TransferSegment {
  start: number;
  end: number;
  state: TransferSegmentState;
  receivedAt: number | null;
  reason: string | null;
  evidence: string | null;
}

export interface Transfer {
  id: string;
  roll: string;
  from: string;
  to: string;
  segments: TransferSegment[];
  state: 'requested' | 'in-transit' | 'partial' | 'received' | 'cancelled';
  expectedAt: number;
  requestedAt: number;
  dispatchedAt: number | null;
  receivedAt: number | null;
  note: string | null;
  by: string;
}

export interface Quote {
  id: string;
  order: string;
  profile: string;
  pattern: string;
  quantity: number;
  expires: number;
  deadline: number;
  location: string;
  material: number;
  labour: number;
  total: number;
  deposit: number;
  currency: string;
  needs: Need[];
  pieces: string[];
  state: 'offered' | 'accepted' | 'expired' | 'superseded';
  offeredAt: number;
  acceptedAt: number | null;
}

export interface Order {
  id: string;
  customer: string;
  location: string;
  state: 'intake' | 'accepted' | 'cutting' | 'assembly' | 'fitting' | 'finishing' | 'ready' | 'delivered' | 'cancelled';
  quote: string | null;
  profile: string | null;
  promisedAt: number | null;
  channel: Channel;
  createdAt: number;
  updatedAt: number;
  readyAt: number | null;
  deliveredAt: number | null;
}

export interface Bay {
  id: string;
  location: string;
  supported: SlotType[];
  opens: number;
  closes: number;
  minMinutes: number;
  maxMinutes: number;
  accessible: boolean;
  paused: boolean;
}

export interface Shift {
  id: string;
  person: string;
  location: string;
  starts: number;
  ends: number;
  can: SlotType[];
}

export interface Appointment {
  id: string;
  order: string;
  type: SlotType;
  bay: string;
  person: string;
  starts: number;
  ends: number;
  revision: number;
  accessible: boolean;
  state: 'booked' | 'checked-in' | 'finished' | 'cancelled' | 'missed';
  arrivedAt: number | null;
  completedAt: number | null;
  reason: string | null;
}

export interface WorkTicket {
  id: string;
  order: string;
  garment: number;
  phase: 'assembly' | 'adjustment' | 'finish';
  previous: string | null;
  changes: string[];
  state: 'waiting' | 'started' | 'done';
  assigned: string;
  issuedAt: number;
  startedAt: number | null;
  completedAt: number | null;
  note: string | null;
}

export interface Fitting {
  id: string;
  order: string;
  slot: string;
  garment: number;
  round: number;
  outcome: 'pass' | 'adjust';
  profile: string;
  adjustments: Array<{ part: string; delta: number; comment: string }>;
  by: string;
  at: number;
}

export interface Checkpoint {
  id: string;
  order: string;
  garment: number;
  ticket: string;
  result: 'pass' | 'reject';
  issues: Array<{part: string; reason: string}>;
  staff: string;
  at: number;
}

export interface Transaction {
  id: string;
  order: string;
  kind: 'payment' | 'refund';
  amount: number;
  method: 'cash' | 'card' | 'transfer';
  externalRef: string;
  against: string | null;
  at: number;
  by: string;
}

export interface Release {
  id: string;
  order: string;
  channel: Channel;
  collector: string;
  appointment: string | null;
  pieces: number;
  at: number;
  by: string;
}

export interface Intervention {
  id: string;
  order: string;
  garment: number;
  category: 'damage' | 'size-dispute' | 'work-interruption';
  phases: Array<'cut' | 'work' | 'fitting' | 'quality' | 'release'>;
  detail: string;
  openedBy: string;
  openedAt: number;
  resolution: string | null;
  resolvedBy: string | null;
  resolvedAt: number | null;
}

export interface Event {
  sequence: number;
  revision: number;
  subject: string;
  action: string;
  by: string;
  at: number;
  data: unknown;
}

export interface Tables {
  profiles: Profile;
  patterns: Pattern;
  rolls: Roll;
  pieces: Piece;
  transfers: Transfer;
  quotes: Quote;
  orders: Order;
  bays: Bay;
  shifts: Shift;
  appointments: Appointment;
  tickets: WorkTicket;
  fittings: Fitting;
  checks: Checkpoint;
  transactions: Transaction;
  releases: Release;
  interventions: Intervention;
}

export const axes: readonly Axis[] = ['chest', 'waist', 'length', 'arm'];
export const activities: readonly SlotType[] = ['measure','fitting','collection'];
export const roles: readonly Role[] = ['desk','fitter','stock','cutter','inspector','cashier','manager'];
export const partKinds: readonly PartKind[] = ['body','sleeves','lining','trim'];
