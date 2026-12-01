import jwt, { JwtPayload } from 'jsonwebtoken';
import { NextFunction, Request, Response } from 'express';
import env from '@/config/env';
import shopLookupService from '@/services/shop-lookup.service';
import { AccessContextCache, createAccessContextCacheKey } from '@/services/access-context-cache.service';

type UserRole = 'customer' | 'seller' | 'shopAdmin' | 'admin';

type AccessContext = {
  platform_roles?: Array<{ code?: string }>;
  active_shop?: {
    shop_id?: string;
    role?: { code?: string } | null;
  } | null;
  shops?: Array<{
    shop_id?: string;
    membership_status?: string;
    role?: { code?: string } | null;
  }>;
};

type AuthenticatedClaims = JwtPayload & {
  role?: string;
};

export const parseAccessContextResponse = (body: unknown): AccessContext | null => {
  if (!body || typeof body !== 'object') {
    return null;
  }

  const data = (body as { data?: unknown }).data;
  if (!data || typeof data !== 'object') {
    return null;
  }

  const nestedContext = (data as { access_context?: unknown }).access_context;
  const context = nestedContext && typeof nestedContext === 'object'
    ? nestedContext
    : data;

  return Array.isArray((context as AccessContext).shops)
    ? context as AccessContext
    : null;
};

const normalizeRole = (role?: string): string =>
  role?.trim().toLowerCase().replace(/[-\s]/g, '_') ?? '';

const roleFromClaims = (claims: AuthenticatedClaims): UserRole | undefined => {
  const role = normalizeRole(claims.role);
  if (['admin', 'super_admin', 'platform_super_admin', 'superadmin'].includes(role)) {
    return 'admin';
  }
  return undefined;
};

const accessContextCache = new AccessContextCache<AccessContext>();

const getAccessContext = async (
  token: string,
  subject: string,
  tokenExpiresAt?: number,
): Promise<AccessContext> => {
  const cacheKey = createAccessContextCacheKey(subject, token);
  const remainingTokenLifetimeMs = tokenExpiresAt === undefined
    ? Number.POSITIVE_INFINITY
    : tokenExpiresAt - Date.now();
  const maxCacheAgeMs = Math.max(0, Math.min(1_000, remainingTokenLifetimeMs));
  return accessContextCache.getOrLoad(cacheKey, async () => {
    const response = await fetch(`${env.AUTH_SERVICE_URL.replace(/\/+$/, '')}/api/v1/me/access-context`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    });

    if (!response.ok) {
      throw new Error('Unable to verify authorization context');
    }

    const context = parseAccessContextResponse(await response.json());
    if (!context) {
      throw new Error('Authorization context is missing');
    }
    return context;
  }, maxCacheAgeMs);
};

export const collectAuthorizedShopIds = (context: AccessContext, ownedShopIds: string[]): string[] =>
  [...new Set([
    ...(context.shops ?? [])
      .filter((shop) => shop.membership_status === 'active' && typeof shop.shop_id === 'string')
      .map((shop) => shop.shop_id as string),
    ...ownedShopIds,
  ])];

export const selectAuthorizedShopId = (
  requestedShopId: string | undefined,
  activeShopId: string | undefined,
  authorizedShopIds: string[],
): string | null => {
  const shopId = requestedShopId || activeShopId;
  return shopId && authorizedShopIds.includes(shopId) ? shopId : null;
};

export const needsOwnedShopLookup = (
  context: AccessContext,
  requestedShopId: string | undefined,
  isInvoiceReadRoute: boolean,
): boolean => {
  const contextShopIds = collectAuthorizedShopIds(context, []);
  if (isInvoiceReadRoute && contextShopIds.length === 0) {
    return false;
  }
  return selectAuthorizedShopId(
    requestedShopId,
    context.active_shop?.shop_id,
    contextShopIds,
  ) === null;
};

export const isCustomerInvoiceByNumberRoute = (
  requestPath: string,
  requestedRole: string | undefined,
): boolean =>
  normalizeRole(requestedRole) === 'customer'
  && /(?:^|\/)invoices\/by-number\/[^/]+$/.test(requestPath);

export const auth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const authHeader = req.header('authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ success: false, message: 'Invalid token' });
    return;
  }

  if (!env.JWT_SECRET) {
    res.status(503).json({ success: false, message: 'Invoice authentication is not configured' });
    return;
  }

  try {
    const claims = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }) as AuthenticatedClaims;
    if (typeof claims.sub !== 'string' || !claims.sub.trim()) {
      res.status(401).json({ success: false, message: 'Authenticated user ID is missing' });
      return;
    }

    const platformRole = roleFromClaims(claims);
    const requestedShopId = req.header('x-shop-id')?.trim();
    const requestPath = (req.originalUrl ?? req.path).split('?')[0];
    const isCustomerOnlyRoute = [
      '/invoices/my-invoices',
      '/invoices/partial',
    ].some((route) => requestPath.endsWith(route))
      || (req.method === 'GET' && isCustomerInvoiceByNumberRoute(requestPath, req.header('x-user-role')))
      || (req.method === 'POST' && requestPath.endsWith('/upload-slip'))
      || (
        req.method === 'GET'
        && /\/invoices\/[^/]+(?:\/pdf|\/receipt(?:\/pdf)?)$/.test(requestPath)
        && normalizeRole(req.header('x-user-role')) === 'customer'
      );
    const isInvoiceReadRoute = req.method === 'GET'
      && (/\/invoices\/[^/]+(?:\/(?:pdf|thermal-pdf|receipt(?:\/pdf)?))?$/.test(requestPath)
        || requestPath.endsWith('/invoices/shop-invoices')
        || (req.header('x-user-role') !== undefined
          && normalizeRole(req.header('x-user-role')) !== 'customer'
          && /\/invoices\/by-number\/[^/]+$/.test(requestPath)));
    const isShopInvoiceListRoute = req.method === 'GET'
      && requestPath.endsWith('/invoices/shop-invoices');
    const isStaffInvoiceReadRoute = isInvoiceReadRoute
      && normalizeRole(req.header('x-user-role')) !== 'customer';

    if (platformRole) {
      req.user = { id: claims.sub, customerId: claims.sub, role: platformRole, shopId: requestedShopId, token };
      next();
      return;
    }

    if (isCustomerOnlyRoute) {
      req.user = { id: claims.sub, customerId: claims.sub, role: 'customer', token };
      next();
      return;
    }

    const context = await getAccessContext(
      token,
      claims.sub,
      typeof claims.exp === 'number' ? claims.exp * 1_000 : undefined,
    );
    let ownedShopIds: string[] = [];
    const contextShopIds = collectAuthorizedShopIds(context, []);
    const shouldResolveOwnedShops = isShopInvoiceListRoute
      ? contextShopIds.length === 0
      : isStaffInvoiceReadRoute
        ? contextShopIds.length === 0
        : needsOwnedShopLookup(context, requestedShopId, isInvoiceReadRoute);
    if (shouldResolveOwnedShops) {
      try {
        ownedShopIds = await shopLookupService.getShopIdsForUser(claims.sub, token);
      } catch {
        res.status(503).json({ success: false, message: 'Shop authorization could not be verified' });
        return;
      }
    }

    const shopIds = collectAuthorizedShopIds(context, ownedShopIds);
    if (isShopInvoiceListRoute) {
      if (requestedShopId && !shopIds.includes(requestedShopId)) {
        res.status(403).json({ success: false, message: 'User is not assigned to the requested shop' });
        return;
      }
      if (shopIds.length === 0) {
        res.status(403).json({ success: false, message: 'User is not assigned to a shop' });
        return;
      }
      const activeShopId = context.active_shop?.shop_id;
      req.user = {
        id: claims.sub,
        customerId: claims.sub,
        role: 'shopAdmin',
        shopId: requestedShopId ?? (activeShopId && shopIds.includes(activeShopId) ? activeShopId : shopIds[0]),
        shopIds,
        token,
      };
      next();
      return;
    }
    if (isStaffInvoiceReadRoute) {
      if (requestedShopId && !shopIds.includes(requestedShopId)) {
        res.status(403).json({ success: false, message: 'User is not assigned to the requested shop' });
        return;
      }
      if (shopIds.length === 0) {
        res.status(403).json({ success: false, message: 'User is not assigned to a shop' });
        return;
      }
      const activeShopId = context.active_shop?.shop_id;
      req.user = {
        id: claims.sub,
        customerId: claims.sub,
        role: 'shopAdmin',
        shopId: requestedShopId ?? (activeShopId && shopIds.includes(activeShopId) ? activeShopId : shopIds[0]),
        shopIds,
        token,
      };
      next();
      return;
    }
    if (isInvoiceReadRoute && shopIds.length === 0) {
      req.user = { id: claims.sub, customerId: claims.sub, role: 'customer', token };
      next();
      return;
    }

    const shopId = selectAuthorizedShopId(requestedShopId, context.active_shop?.shop_id, shopIds);
    if (!shopId) {
      res.status(403).json({ success: false, message: 'User is not assigned to the requested shop' });
      return;
    }

    req.user = { id: claims.sub, customerId: claims.sub, role: 'shopAdmin', shopId, shopIds, token };
    next();
  } catch (error) {
    const message = error instanceof jwt.TokenExpiredError ? 'Token expired' : 'Invalid authentication token';
    res.status(401).json({ success: false, message });
  }
};

export const requireRoles = (...allowedRoles: UserRole[]) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user?.role || !allowedRoles.includes(req.user.role)) {
      res.status(403).json({ success: false, message: 'Forbidden: insufficient role permissions' });
      return;
    }
    next();
  };
};
