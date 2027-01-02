import { parse, pathToRegexp } from 'path-to-regexp';
import { OpenAPIV3, OpenApiRequest, OpenApiRequestMetadata } from './types';
import { Spec, RouteMetadata, toExpressBase } from './openapi.spec.loader';

// Installed copies must agree on the last match, even if their serials collide.
// Keep it separate from public metadata that application hooks can copy.
const matchKey = Symbol.for('express-openapi-validator.routeMatch');

export function routeMatch(req: OpenApiRequest): OpenApiRequestMetadata {
  return req[matchKey];
}

export interface RoutePair {
  expressRoute: string;
  openApiRoute: string;
}
export class OpenApiContext {
  public readonly apiDoc: OpenAPIV3.DocumentV3 | OpenAPIV3.DocumentV3_1;
  public readonly expressRouteMap = {};
  public readonly openApiRouteMap = {};
  public readonly routes: RouteMetadata[] = [];
  public readonly ignoreUndocumented: boolean;
  public readonly useRequestUrl: boolean;
  public readonly serial: number;
  // Serial numbers can repeat across separately installed copies of the library.
  public readonly requestMetadata = new WeakSet<OpenApiRequestMetadata>();

  readonly serverParamNames = new Set<string>();
  private readonly staticBasePaths: string[] = [];
  private readonly templatedBasePaths: string[] = [];
  private readonly templatedMatchers: RegExp[][] = [];
  private readonly ignorePaths: RegExp | Function;

  constructor(
    spec: Spec,
    ignorePaths: RegExp | Function,
    ignoreUndocumented: boolean = false,
    useRequestUrl = false,
  ) {
    this.apiDoc = spec.apiDoc;
    const serverCaptures = new Map<string, number>();
    for (const bp of spec.basePaths) {
      if (bp.includes('{')) {
        const base = bp.replace(/\/$/, '');
        const template = toExpressBase(base);
        this.templatedBasePaths.push(template);
        let count = 0;
        for (const token of parse(template).tokens) {
          if (token.type === 'param' || token.type === 'wildcard') {
            this.serverParamNames.add(token.name);
            count++;
          }
        }
        serverCaptures.set(base, count);
      } else {
        this.staticBasePaths.push(bp);
      }
    }
    this.routes = spec.routes;
    this.ignorePaths = ignorePaths;
    this.ignoreUndocumented = ignoreUndocumented;
    this.buildRouteMaps(spec.routes, serverCaptures);
    this.useRequestUrl = useRequestUrl;
    // 5.7.2 installs serial-only response hooks even on ignored routes.
    // Keep public matches outside its positive range. Current installations
    // can still share a serial, so ownership also requires the saved match.
    this.serial = -spec.serial;
  }

  public recordMatch(req: OpenApiRequest, match: OpenApiRequestMetadata) {
    req[matchKey] = match;
    this.requestMetadata.add(match);
  }

  public isManagedRoute(path: string, caseSensitive = false): boolean {
    for (const bp of this.staticBasePaths) {
      if (path.startsWith(bp) && !this.shouldIgnoreRoute(path)) {
        return true;
      }
    }
    if (this.templatedBasePaths.length > 0) {
      for (const regexp of this.getTemplatedMatchers(caseSensitive)) {
        // Sticky matching exposes the end of the prefix without allocating a match array.
        regexp.lastIndex = 0;
        if (regexp.test(path) && path[regexp.lastIndex] === '/' && !this.shouldIgnoreRoute(path)) {
          return true;
        }
      }
    }
    return false;
  }

  private getTemplatedMatchers(caseSensitive: boolean): RegExp[] {
    const mode = caseSensitive ? 1 : 0;
    return this.templatedMatchers[mode] ??= this.templatedBasePaths.map((bp) => {
      const { regexp } = pathToRegexp(bp, {
        end: false,
        trailing: false,
        sensitive: caseSensitive,
      });
      return new RegExp(regexp.source, regexp.flags + 'y');
    });
  }

  public shouldIgnoreRoute(path: string) {
    return typeof this.ignorePaths === 'function' ? this.ignorePaths(path) : this.ignorePaths?.test(path);
  }

  public routePair(route: string): RoutePair {
    const methods = this.methods(route);
    if (methods) {
      return {
        expressRoute: methods._expressRoute,
        openApiRoute: methods._openApiRoute,
      };
    }
    return null;
  }

  private methods(route: string) {
    const expressRouteMethods = this.expressRouteMap[route];
    if (expressRouteMethods) return expressRouteMethods;
    const openApiRouteMethods = this.openApiRouteMap[route];
    return openApiRouteMethods;
  }

  // side-effecting builds express/openapi route maps
  private buildRouteMaps(routes: RouteMetadata[], serverCaptures: Map<string, number>): void {
    for (const route of routes) {
      const { basePath, expressRoute, openApiRoute, method } = route;
      const routeMethods = this.expressRouteMap[expressRoute];
      const pathKey = openApiRoute.substring(basePath.length);
      const schema = this.apiDoc.paths[pathKey][method.toLowerCase()];
      if (routeMethods) {
        routeMethods[route.method] = schema;
      } else {
        const { basePath, openApiRoute, expressRoute } = route;
        const routeMethod = { [route.method]: schema };
        const routeDetails = {
          basePath,
          pathKey,
          serverCaptures: serverCaptures.get(basePath) ?? 0,
          _openApiRoute: openApiRoute,
          _expressRoute: expressRoute,
          ...routeMethod,
        };
        this.expressRouteMap[route.expressRoute] = routeDetails;
        this.openApiRouteMap[route.openApiRoute] = routeDetails;
      }
    }
  }
}
