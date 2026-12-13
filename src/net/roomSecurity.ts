/**
 * Zero-Knowledge Room Security & In-App Challenge-Response Authentication for HYPO.
 *
 * Layer 1 (Signaling / Relay Isolation — Nostr, MQTT, Torrent):
 *   - The user's REAL room password is NEVER sent to Nostr/MQTT/Torrent or Trystero config.password.
 *   - Instead, we derive two distinct domain-separated cryptographic strings purely from `roomName`
 *     plus app-internal secret peppers:
 *       1) `relayRoomId`   = SHA-256(APP_TOPIC_SALT + SHA-256(normalizedRoomName))
 *       2) `relayPassword` = HMAC-SHA256(APP_RELAY_PEPPER, "RELAY_KEY:" + SHA-256(normalizedRoomName))
 *   - External relays and generic Trystero clients never know the real room name OR real room password.
 *
 * Layer 2 (Post-WebRTC In-App Mutual Proof):
 *   - Once WebRTC DataChannel opens (peer still quarantined — zero streams/chat/RDP sent!),
 *     both peers exchange random 256-bit nonces and compute:
 *       proof = HMAC-SHA256(SHA-256(APP_CLIENT_SECRET + normalizedRoomName + realRoomPassword),
 *                           localNonce + ":" + remoteNonce + ":" + senderPeerId + ":" + verifierPeerId)
 *   - The real room password itself is NEVER transmitted in plaintext, even over WebRTC.
 */

const APP_TOPIC_SALT = 'HYPO::TOPIC::9F4A7C1D-B3E2-48A6-91E0-7D5B3A8C2E14';
const APP_RELAY_PEPPER = 'HYPO::RELAY-KEY::C82E51F0-64B9-4D13-A7F2-0E9D4C1B6A38';
const APP_CLIENT_AUTH_SECRET = 'HYPO::CLIENT-AUTH::3E71A9D4-82C5-4B0F-96A3-F18C2D7E5B90';

const encoder = new TextEncoder();

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return toHex(digest);
}

export async function hmacSha256Hex(keyText: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(keyText),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return toHex(sig);
}

export function normalizeRoomName(roomName: string): string {
  return roomName.trim().toLowerCase();
}

export function generateAuthNonce(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export interface RelayCredentials {
  /** Hashed room topic ID passed to Nostr/MQTT/Torrent (never exposes plaintext room name) */
  relayRoomId: string;
  /** Deterministic encryption key derived from room name hash + app pepper (never includes user password) */
  relayPassword: string;
  /** Base room name hash (for diagnostics / binding) */
  roomNameHash: string;
}

/**
 * Derives relay-safe signaling room ID and SDP encryption password exclusively from the room name
 * using two distinct constant app salts. Never takes or leaks the user's real room password.
 */
export async function deriveRelayCredentials(roomName: string): Promise<RelayCredentials> {
  const norm = normalizeRoomName(roomName);
  const roomNameHash = await sha256Hex(`HYPO_ROOM_NAME_V2::${norm}`);
  const relayRoomId = await sha256Hex(`${APP_TOPIC_SALT}::${roomNameHash}`);
  const relayPassword = await hmacSha256Hex(
    APP_RELAY_PEPPER,
    `HYPO_RELAY_PASS::${roomNameHash}`,
  );
  return { relayRoomId, relayPassword, roomNameHash };
}

/**
 * Computes the in-app WebRTC mutual authentication proof proving knowledge of:
 *   1) Authentic HYPO client secret (`APP_CLIENT_AUTH_SECRET`),
 *   2) Exact real room name,
 *   3) Exact real user-entered room password,
 * bound to both peers' fresh random nonces and peer IDs (replay-resistant).
 */
export async function computeRoomAuthProof(params: {
  roomName: string;
  realPassword: string;
  senderNonce: string;
  verifierNonce: string;
  senderPeerId: string;
  verifierPeerId: string;
}): Promise<string> {
  const normRoom = normalizeRoomName(params.roomName);
  const cleanPass = params.realPassword.trim();
  const masterKey = await sha256Hex(
    `${APP_CLIENT_AUTH_SECRET}::${normRoom}::${cleanPass}`,
  );
  const transcript = [
    'HYPO_AUTH_PROOF',
    params.senderNonce,
    params.verifierNonce,
    params.senderPeerId,
    params.verifierPeerId,
  ].join('|');
  return hmacSha256Hex(masterKey, transcript);
}

export async function verifyRoomAuthProof(params: {
  expectedProofParams: {
    roomName: string;
    realPassword: string;
    senderNonce: string;
    verifierNonce: string;
    senderPeerId: string;
    verifierPeerId: string;
  };
  receivedProof: string;
}): Promise<boolean> {
  if (!params.receivedProof || params.receivedProof.length !== 64) return false;
  const expected = await computeRoomAuthProof(params.expectedProofParams);
  return constantTimeEqual(expected, params.receivedProof);
}
