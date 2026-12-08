import { Injectable } from "@nestjs/common";
import { type Role, SESSION_COOKIE_NAME, hasPermission } from "@helpharbor/contracts";
import type { ObjectId } from "mongodb";
import { SessionsRepository } from "../auth/sessions.repository";
import { readCookie } from "../http/cookies";
import { TenancyRepository } from "../tenants/tenancy.repository";

/** Who is behind a socket. The cookie token stays in memory only and is never logged or sent. */
export interface SocketIdentity {
  token: string;
  sessionId: ObjectId;
  userId: ObjectId;
  displayName: string;
  /** The session's active workspace when the socket connected; the socket stays bound to it. */
  tenantId: ObjectId;
  role: Role;
}

export type SocketAuthFailure = "unauthenticated" | "session_expired" | "no_workspace" | "forbidden";

export type SocketAuthResult = { ok: true; identity: SocketIdentity } | { ok: false; code: SocketAuthFailure };

/**
 * The checks of `SessionGuard`, `TenantGuard` and `RolesGuard` for sockets:
 * a live session cookie, a user that is not disabled, a membership in the
 * session's active workspace read fresh from the database, and `tickets:read`.
 */
@Injectable()
export class SocketAuthenticator {
  constructor(
    private readonly sessions: SessionsRepository,
    private readonly tenancy: TenancyRepository,
  ) {}

  /** Handshake: reads the session cookie the browser sends with the upgrade or polling request. */
  async authenticate(cookieHeader: string | undefined, now = new Date()): Promise<SocketAuthResult> {
    const token = readCookie(cookieHeader, SESSION_COOKIE_NAME);
    if (!token) return { ok: false, code: "unauthenticated" };
    return this.check(token, null, now);
  }

  /**
   * Re-runs every check for a connected socket. Signing out, a revoked
   * session, a removed membership or switching the session to another
   * workspace all end the socket; a changed role is picked up.
   */
  revalidate(identity: SocketIdentity, now = new Date()): Promise<SocketAuthResult> {
    return this.check(identity.token, identity.tenantId, now);
  }

  private async check(token: string, boundTenantId: ObjectId | null, now: Date): Promise<SocketAuthResult> {
    const lookup = await this.sessions.lookup(token, now);
    if (lookup.state !== "active") return { ok: false, code: "session_expired" };
    const { session } = lookup;

    const user = await this.tenancy.findUserById(session.userId);
    if (!user || user.disabledAt) return { ok: false, code: "session_expired" };

    const tenantId = session.activeTenantId;
    if (!tenantId || (boundTenantId && !boundTenantId.equals(tenantId))) return { ok: false, code: "no_workspace" };
    const role = await this.tenancy.findRole(tenantId, user._id);
    if (!role) return { ok: false, code: "no_workspace" };
    if (!hasPermission(role, "tickets:read")) return { ok: false, code: "forbidden" };

    return {
      ok: true,
      identity: { token, sessionId: session._id, userId: user._id, displayName: user.displayName, tenantId, role },
    };
  }
}
