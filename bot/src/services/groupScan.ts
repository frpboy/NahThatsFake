// Free group scanning: pure helpers (limits, URL pick, risk wording).
//
// Group scans have no per-user credits, so the ONLY thing that bounds the
// paid-provider cost (Sightengine, VirusTotal, Safe Browsing) is this
// limiter. It is deliberately conservative and env-tunable. State is
// in-memory, so a bot restart resets the counters; the global daily cap
// still bounds a single day's worst case per process lifetime.

export interface GroupScanLimits {
  perUserWindowMs: number;
  perUserMax: number;
  perGroupPerHour: number;
  perGroupPerDay: number;
  globalPerDay: number;
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function loadGroupScanLimits(): GroupScanLimits {
  return {
    perUserWindowMs: 10 * 60 * 1000,
    perUserMax: intEnv('GROUP_SCAN_PER_USER_10MIN', 3),
    perGroupPerHour: intEnv('GROUP_SCAN_PER_GROUP_HOUR', 10),
    perGroupPerDay: intEnv('GROUP_SCAN_PER_GROUP_DAY', 30),
    globalPerDay: intEnv('GROUP_SCAN_GLOBAL_DAY', 60)
  };
}

export type LimitReason = 'user' | 'group_hour' | 'group_day' | 'global_day';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_TRACKED_KEYS = 20000;

export class GroupScanLimiter {
  private userHits = new Map<string, number[]>();
  private groupHits = new Map<string, number[]>();
  private globalHits: number[] = [];

  constructor(private limits: GroupScanLimits) {}

  private static prune(hits: number[], now: number, windowMs: number): number[] {
    return hits.filter((t) => now - t < windowMs);
  }

  private bound(map: Map<string, number[]>): void {
    while (map.size >= MAX_TRACKED_KEYS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /**
   * Call ONLY right before a paid provider call. All four limits are checked
   * first; a hit is recorded only when every limit passes, so a refused
   * request never consumes budget.
   */
  tryConsume(groupId: string, userId: string, now: number = Date.now()):
    { allowed: true } | { allowed: false; reason: LimitReason } {
    const l = this.limits;
    const userKey = `${groupId}:${userId}`;

    this.globalHits = GroupScanLimiter.prune(this.globalHits, now, DAY_MS);
    const g = GroupScanLimiter.prune(this.groupHits.get(groupId) ?? [], now, DAY_MS);
    const u = GroupScanLimiter.prune(this.userHits.get(userKey) ?? [], now, l.perUserWindowMs);

    if (this.globalHits.length >= l.globalPerDay) return { allowed: false, reason: 'global_day' };
    if (g.length >= l.perGroupPerDay) return { allowed: false, reason: 'group_day' };
    if (g.filter((t) => now - t < HOUR_MS).length >= l.perGroupPerHour) {
      return { allowed: false, reason: 'group_hour' };
    }
    if (u.length >= l.perUserMax) return { allowed: false, reason: 'user' };

    this.globalHits.push(now);
    g.push(now);
    u.push(now);
    this.bound(this.groupHits);
    this.bound(this.userHits);
    this.groupHits.set(groupId, g);
    this.userHits.set(userKey, u);
    return { allowed: true };
  }
}

export function extractFirstUrl(text: string | undefined | null): string | null {
  if (!text) return null;
  const m = text.match(/https?:\/\/[^\s<>"']+/i);
  if (!m) return null;
  return m[0].replace(/[),.;!?]+$/, '');
}

/** Only worth a group reply when the result is not clearly fine. */
export function shouldAlert(risk: 'HIGH' | 'MEDIUM' | 'LOW'): boolean {
  return risk === 'HIGH' || risk === 'MEDIUM';
}

export const GROUP_JOIN_MESSAGE =
  '👋 *Nah That\'s Fake* is free to use in groups.\n\n' +
  'A group admin can turn on automatic scanning of images and links with /protect on ' +
  '(turn it off any time with /protect off, check with /protect status).\n\n' +
  'Make me an admin so I can see group messages. Images and links are checked by third-party ' +
  'services, and I only post when something looks risky.';

export function protectStatusText(enabled: boolean): string {
  return enabled
    ? '🛡️ Group protection is *ON*. I scan images and links here and reply only when something looks risky. Free, with usage limits.'
    : '⚪ Group protection is *OFF*. A group admin can turn it on with /protect on.';
}

export const PROTECT_ON_TEXT =
  '🛡️ *Group protection is now ON.*\n\n' +
  'I will check images and links posted here and reply only when something looks risky. ' +
  'It is free but rate-limited, so heavy bursts may be skipped. ' +
  'Images and links are sent to third-party scanning services. Turn it off with /protect off.';

export const PROTECT_OFF_TEXT = '⚪ Group protection is now *OFF*. I will not scan messages here.';
export const PROTECT_ADMIN_ONLY_TEXT = '❌ Only a group admin can change group protection.';
export const PROTECT_GROUP_ONLY_TEXT = '❌ /protect only works inside a group.';
