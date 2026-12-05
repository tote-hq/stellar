/**
 * Which checkout screen a shopper status draws.
 *
 * Pure and framework-free, like chat-state.ts. The modals render the id.
 * A price, a code and a viewer URL are not inputs the screen trusts from
 * the model: this function only reads the status the server already built.
 *
 * `self` and `dry_run` still return an id. The modals keep today's manual
 * chrome and today's demo copy instead of replacing them.
 */
import { shopperCopy } from './coto-real.ts';
import { CHARGED_COINCIDE_ES } from './copy.ts';

export type ChallengeScreenId =
  | 'progress'
  | 'approve'
  | 'question'
  | 'done'
  | 'op_pay'
  | 'op_queue'
  | 'refunded';

export interface ShopperChallenge {
  kind?: string;
  audience?: string;
  label?: string;
  storeCentavos?: number;
  approvedCentavos?: number;
}

export interface ShopperScreenStatus {
  stage?: string | null;
  phase?: string | null;
  payment?: string | null;
  mode?: string | null;
  fulfillmentMode?: string | null;
  checkoutKind?: string | null;
  queuePosition?: number | null;
  awaitingApproval?: boolean;
  challenge?: ShopperChallenge | null;
  chargedTotalCentavos?: number | null;
  approvedCentavos?: number | null;
  approvedGoodsCentavos?: number | null;
  code?: string | null;
  error?: string | null;
  failedLine?: string | null;
  storeOrderId?: string | null;
}

export interface ChallengeScreen {
  id: ChallengeScreenId;
  queuePosition?: number;
  storeCentavos?: number;
  approvedCentavos?: number;
  chargedCentavos?: number;
  coincide?: boolean;
  line?: string;
  phase?: string;
  label?: string;
  storeOrderId?: string | null;
}

const OPERATOR_KINDS = new Set(['otp', 'bank_push', 'captcha', 'card', 'unknown']);

function whole(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

function amountsFrom(challenge: ShopperChallenge): { store?: number; approved?: number } {
  const store = whole(challenge.storeCentavos);
  const approved = whole(challenge.approvedCentavos);
  if (store != null && approved != null) return { store, approved };
  const label = challenge.label ?? '';
  const matched = label.match(/(\d+)\D+(\d+)/);
  return {
    store: store ?? (matched ? Number(matched[1]) : undefined),
    approved: approved ?? (matched ? Number(matched[2]) : undefined),
  };
}

function operatorChallenge(status: ShopperScreenStatus): boolean {
  const kind = status.challenge?.kind;
  if (!kind || kind === 'question' || !OPERATOR_KINDS.has(kind)) return false;
  const audience = status.challenge?.audience;
  return audience == null || audience === 'operator';
}

/** The screen for this status. Never a code, a CAPTCHA or a viewer. */
export function challengeScreen(status: ShopperScreenStatus): ChallengeScreen {
  if (status.stage === 'refunded') {
    const code = typeof status.code === 'string' && status.code ? status.code : null;
    const line = code
      ? shopperCopy(code, status.payment, status.failedLine)
      : (typeof status.error === 'string' && status.error ? status.error : shopperCopy(null));
    return { id: 'refunded', line };
  }

  const placed = status.stage === 'done' || status.payment === 'placed' || status.phase === 'placed';
  if (placed) {
    const charged = whole(status.chargedTotalCentavos);
    const approved = whole(status.approvedCentavos) ?? whole(status.approvedGoodsCentavos);
    const coincide = charged != null && approved != null && charged === approved;
    return {
      id: 'done',
      ...(charged != null ? { chargedCentavos: charged } : {}),
      ...(approved != null ? { approvedCentavos: approved } : {}),
      ...(coincide ? { coincide: true, line: CHARGED_COINCIDE_ES } : {}),
      ...(status.storeOrderId ? { storeOrderId: status.storeOrderId } : {}),
    };
  }

  if (status.challenge?.kind === 'question') {
    const amounts = amountsFrom(status.challenge);
    return {
      id: 'question',
      ...(amounts.store != null ? { storeCentavos: amounts.store } : {}),
      ...(amounts.approved != null ? { approvedCentavos: amounts.approved } : {}),
      ...(status.challenge.label ? { label: status.challenge.label } : {}),
    };
  }

  if (status.phase === 'shop') return { id: 'progress', phase: 'shop' };

  if (status.phase === 'needs_human' || operatorChallenge(status)) {
    return { id: 'progress', phase: status.phase ?? 'needs_human' };
  }

  if (status.fulfillmentMode === 'operator' && typeof status.queuePosition === 'number') {
    return { id: 'op_queue', queuePosition: status.queuePosition };
  }
  if (status.fulfillmentMode === 'operator' && status.phase === 'queued') {
    return {
      id: 'op_queue',
      ...(typeof status.queuePosition === 'number' ? { queuePosition: status.queuePosition } : {}),
    };
  }

  const awaiting = status.awaitingApproval === true || (status.stage === 'quoted' && status.fulfillmentMode !== 'operator');
  if (awaiting) return { id: 'approve' };

  if (status.fulfillmentMode === 'operator' && (status.stage === 'quoted' || status.stage === 'locked')) {
    return { id: 'op_pay' };
  }

  return { id: 'progress', ...(status.phase ? { phase: status.phase } : {}) };
}
