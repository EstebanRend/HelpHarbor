import { RequestMethod, type Type } from "@nestjs/common";
import { GUARDS_METADATA, METHOD_METADATA, MODULE_METADATA, PATH_METADATA, VERSION_METADATA } from "@nestjs/common/constants";
import { ANY_MEMBER, IS_PUBLIC, RATE_LIMIT_POLICY, REQUIRED_PERMISSION, SKIP_TENANT } from "../auth/decorators";

/** One HTTP route as the global guards will see it. */
export interface RouteEntry {
  method: string;
  path: string;
  /** `public`, `session` (no workspace), `member` (any role) or `permission:<name>`. */
  access: string;
  /** Rate-limit policy beyond the `writes` default, or `-`. */
  rateLimit: string;
  /** Guards on the route itself, after the global ones (e.g. the webhook signature check). */
  guards: string[];
  /** Access rules that contradict each other; an audited route has none. */
  conflicts: string[];
}

type ModuleRef = Type<unknown> | { module: Type<unknown> } | undefined;

function joinPath(...parts: string[]): string {
  const joined = parts
    .flatMap((part) => part.split("/"))
    .filter((segment) => segment.length > 0)
    .join("/");
  return `/${joined}`;
}

function metadata<T>(key: string, ...targets: object[]): T | undefined {
  for (const target of targets) {
    const value = Reflect.getMetadata(key, target) as T | undefined;
    if (value !== undefined) return value;
  }
  return undefined;
}

function controllersOf(root: Type<unknown>): Type<unknown>[] {
  const seen = new Set<unknown>();
  const controllers: Type<unknown>[] = [];
  const visit = (ref: ModuleRef): void => {
    const module = ref && "module" in ref ? ref.module : ref;
    if (!module || seen.has(module)) return;
    seen.add(module);
    for (const controller of (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, module) as Type<unknown>[] | undefined) ?? []) {
      if (!controllers.includes(controller)) controllers.push(controller);
    }
    for (const child of (Reflect.getMetadata(MODULE_METADATA.IMPORTS, module) as ModuleRef[] | undefined) ?? []) visit(child);
  };
  visit(root);
  return controllers;
}

/**
 * Every route the module tree serves, read from the same decorator metadata
 * the global guards read, so the audit table cannot drift from the code.
 * Paths use the `api` prefix and URI versioning that `configureApp` sets.
 */
export function routeInventory(root: Type<unknown>): RouteEntry[] {
  const routes: RouteEntry[] = [];
  for (const controller of controllersOf(root)) {
    const base = metadata<string>(PATH_METADATA, controller) ?? "";
    const classVersion = metadata<string>(VERSION_METADATA, controller);
    const prototype = controller.prototype as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(prototype)) {
      const handler = prototype[name];
      if (name === "constructor" || typeof handler !== "function") continue;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      const sub = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
      if (method === undefined || sub === undefined) continue;

      const version = metadata<string>(VERSION_METADATA, handler) ?? classVersion;
      const isPublic = metadata<boolean>(IS_PUBLIC, handler, controller) === true;
      const skipTenant = metadata<boolean>(SKIP_TENANT, handler, controller) === true;
      const anyMember = metadata<boolean>(ANY_MEMBER, handler, controller) === true;
      const permission = metadata<string>(REQUIRED_PERMISSION, handler, controller);

      const declared = [isPublic && "public", skipTenant && "session", anyMember && "member", permission && `permission:${permission}`].filter(
        (value): value is string => typeof value === "string",
      );
      const conflicts: string[] = [];
      if (declared.length === 0) conflicts.push("no access rule");
      if (declared.length > 1) conflicts.push(`several access rules: ${declared.join(", ")}`);

      const guards = ((metadata<Type<unknown>[]>(GUARDS_METADATA, handler, controller) ?? []) as Array<{ name?: string }>).map((guard) => guard.name ?? "anonymous");
      routes.push({
        method: RequestMethod[method],
        path: joinPath("api", version ? `v${version}` : "", base, sub),
        access: declared[0] ?? "none",
        rateLimit: metadata<string>(RATE_LIMIT_POLICY, handler, controller) ?? "-",
        guards,
        conflicts,
      });
    }
  }
  return routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}
