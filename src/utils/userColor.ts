export interface UserColorTheme {
  hex: string;
  bg: string;
  border: string;
  text: string;
  badgeBg: string;
}

// 16 maximally distinct, high-contrast colors on dark UI
const PALETTE: UserColorTheme[] = [
  { hex: '#22D3EE', bg: 'rgba(34, 211, 238, 0.14)', border: 'rgba(34, 211, 238, 0.40)', text: '#67E8F9', badgeBg: 'rgba(34, 211, 238, 0.25)' },
  { hex: '#A78BFA', bg: 'rgba(167, 139, 250, 0.14)', border: 'rgba(167, 139, 250, 0.40)', text: '#C4B5FD', badgeBg: 'rgba(167, 139, 250, 0.25)' },
  { hex: '#34D399', bg: 'rgba(52, 211, 153, 0.14)', border: 'rgba(52, 211, 153, 0.40)', text: '#6EE7B7', badgeBg: 'rgba(52, 211, 153, 0.25)' },
  { hex: '#FBBF24', bg: 'rgba(251, 191, 36, 0.14)', border: 'rgba(251, 191, 36, 0.40)', text: '#FDE68A', badgeBg: 'rgba(251, 191, 36, 0.25)' },
  { hex: '#FB7185', bg: 'rgba(251, 113, 133, 0.14)', border: 'rgba(251, 113, 133, 0.40)', text: '#FDA4AF', badgeBg: 'rgba(251, 113, 133, 0.25)' },
  { hex: '#60A5FA', bg: 'rgba(96, 165, 250, 0.14)', border: 'rgba(96, 165, 250, 0.40)', text: '#93C5FD', badgeBg: 'rgba(96, 165, 250, 0.25)' },
  { hex: '#F472B6', bg: 'rgba(244, 114, 182, 0.14)', border: 'rgba(244, 114, 182, 0.40)', text: '#F9A8D4', badgeBg: 'rgba(244, 114, 182, 0.25)' },
  { hex: '#A3E635', bg: 'rgba(163, 230, 53, 0.14)', border: 'rgba(163, 230, 53, 0.40)', text: '#BEF264', badgeBg: 'rgba(163, 230, 53, 0.25)' },
  { hex: '#FB923C', bg: 'rgba(251, 146, 60, 0.14)', border: 'rgba(251, 146, 60, 0.40)', text: '#FDBA74', badgeBg: 'rgba(251, 146, 60, 0.25)' },
  { hex: '#2DD4BF', bg: 'rgba(45, 212, 191, 0.14)', border: 'rgba(45, 212, 191, 0.40)', text: '#5EEAD4', badgeBg: 'rgba(45, 212, 191, 0.25)' },
  { hex: '#818CF8', bg: 'rgba(129, 140, 248, 0.14)', border: 'rgba(129, 140, 248, 0.40)', text: '#A5B4FC', badgeBg: 'rgba(129, 140, 248, 0.25)' },
  { hex: '#FACC15', bg: 'rgba(250, 204, 21, 0.14)', border: 'rgba(250, 204, 21, 0.40)', text: '#FEF08A', badgeBg: 'rgba(250, 204, 21, 0.25)' },
  { hex: '#F87171', bg: 'rgba(248, 113, 113, 0.14)', border: 'rgba(248, 113, 113, 0.40)', text: '#FCA5A5', badgeBg: 'rgba(248, 113, 113, 0.25)' },
  { hex: '#4ADE80', bg: 'rgba(74, 222, 128, 0.14)', border: 'rgba(74, 222, 128, 0.40)', text: '#86EFAC', badgeBg: 'rgba(74, 222, 128, 0.25)' },
  { hex: '#E879F9', bg: 'rgba(232, 121, 249, 0.14)', border: 'rgba(232, 121, 249, 0.40)', text: '#F0ABFC', badgeBg: 'rgba(232, 121, 249, 0.25)' },
  { hex: '#38BDF8', bg: 'rgba(56, 189, 248, 0.14)', border: 'rgba(56, 189, 248, 0.40)', text: '#7DD3FC', badgeBg: 'rgba(56, 189, 248, 0.25)' },
];

function hashSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function getUserColor(seed: string): UserColorTheme {
  return PALETTE[hashSeed(seed || 'user') % PALETTE.length];
}

/**
 * Deterministically assigns a collision-free unique color to EVERY participant in a room
 * (guaranteed distinct for up to 16 concurrent participants, and identical across all peers' screens!).
 */
export function assignRoomUserColors(memberIds: string[]): Record<string, UserColorTheme> {
  const uniqueSorted = Array.from(new Set(memberIds.filter(Boolean))).sort();
  const usedSlots = new Set<number>();
  const map: Record<string, UserColorTheme> = {};

  for (const id of uniqueSorted) {
    const start = hashSeed(id) % PALETTE.length;
    let chosen = start;
    for (let step = 0; step < PALETTE.length; step++) {
      const candidate = (start + step) % PALETTE.length;
      if (!usedSlots.has(candidate)) {
        chosen = candidate;
        break;
      }
    }
    usedSlots.add(chosen);
    map[id] = PALETTE[chosen];
  }
  return map;
}

export function getRoomUserColor(targetId: string, allMemberIds: string[]): UserColorTheme {
  if (!targetId) return PALETTE[0];
  const assigned = assignRoomUserColors(
    allMemberIds.includes(targetId) ? allMemberIds : [...allMemberIds, targetId],
  );
  return assigned[targetId] ?? getUserColor(targetId);
}
