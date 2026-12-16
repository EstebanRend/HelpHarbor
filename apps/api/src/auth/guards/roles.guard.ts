import { type CanActivate, type ExecutionContext, Injectable, Logger } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { hasPermission, type Permission } from "@helpharbor/contracts";
import type { Request } from "express";
import { ApiError } from "../../http/api-error";
import { ANY_MEMBER, IS_PUBLIC, REQUIRED_PERMISSION, SKIP_TENANT } from "../decorators";

/**
 * Checks `@RequirePermission()` against the role in the active workspace.
 * Deny by default: a route behind the session that declares no access rule
 * (`@RequirePermission`, `@AnyMember`, `@SkipTenant` or `@Public`) is refused,
 * so a forgotten decorator cannot open an endpoint to every role.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  private readonly logger = new Logger("Authz");

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    const permission = this.reflector.getAllAndOverride<Permission | undefined>(REQUIRED_PERMISSION, targets);
    if (!permission) {
      if ([IS_PUBLIC, SKIP_TENANT, ANY_MEMBER].some((key) => this.reflector.getAllAndOverride<boolean>(key, targets))) return true;
      this.logger.error({ msg: "route declares no access rule; refused", event: "authz.undeclared_route", handler: context.getHandler().name });
      throw ApiError.forbidden();
    }

    const role = context.switchToHttp().getRequest<Request>().auth?.tenant?.role;
    if (!role) {
      throw new Error("RequirePermission needs TenantGuard; do not combine it with SkipTenant or Public");
    }
    if (!hasPermission(role, permission)) throw ApiError.forbidden();
    return true;
  }
}
