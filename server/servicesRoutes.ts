import { Express, Request, Response } from 'express';
import { AuthedRequest } from './authRoutes.js';
import { ErpStore } from './erpStore.js';
import { generateSlotsForDate, getTodayIstDate } from './appointmentRoutes.js';
import { UnifiedServicesStore } from './servicesStore.js';
import { ServerUser } from './types.js';

function ok(res: Response, data: unknown, message = 'OK', status = 200, extraMeta?: Record<string, unknown>) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  return res.status(status).json({
    success: true,
    message,
    data,
    meta: {
      timestamp: new Date().toISOString(),
      ...(extraMeta ?? {}),
    },
  });
}

function fail(res: Response, message: string, status = 400) {
  return res.status(status).json({
    success: false,
    message,
    data: null,
    meta: { timestamp: new Date().toISOString() },
  });
}

export function registerUnifiedServicesRoutes(
  app: Express,
  unifiedStore: UnifiedServicesStore,
  erp: ErpStore,
  resolveOptionalUser: (req: Request) => ServerUser | null
) {
  // Single central full catalog payload (categories, subcategories, services, stats)
  app.get('/api/services/catalog', (req: Request, res: Response) => {
    const user = resolveOptionalUser(req);
    const canSeeCost = Boolean(user && ['ADMIN', 'MANAGER', 'AUDITOR'].includes(user.role));
    const includeInactive = req.query.includeInactive === 'true' || Boolean(user && user.role !== 'CUSTOMER');

    const categories = unifiedStore.listCategories(includeInactive);
    const subcategories = unifiedStore.listSubcategories(includeInactive);
    const services = unifiedStore.listServices({
      activeOnly: req.query.active === 'true' || (!user && req.query.includeInactive !== 'true'),
      categoryId: typeof req.query.categoryId === 'string' ? req.query.categoryId : undefined,
      subcategoryId: typeof req.query.subcategoryId === 'string' ? req.query.subcategoryId : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      includeInternalCost: canSeeCost,
    });
    const stats = unifiedStore.getStats({ includeOrders: Boolean(user && user.role !== 'CUSTOMER') });

    return ok(res, {
      categories,
      subcategories,
      services,
      stats,
    });
  });

  // GET /api/services -> all services from single central store
  app.get('/api/services', (req: Request, res: Response) => {
    const user = resolveOptionalUser(req);
    const canSeeCost = Boolean(user && ['ADMIN', 'MANAGER', 'AUDITOR'].includes(user.role));
    const activeParam = typeof req.query.active === 'string' ? req.query.active.toLowerCase() : '';
    const activeOnly = activeParam === 'true' || activeParam === '1';

    let list = unifiedStore.listServices({
      activeOnly,
      categoryId: typeof req.query.categoryId === 'string' ? req.query.categoryId : undefined,
      subcategoryId: typeof req.query.subcategoryId === 'string' ? req.query.subcategoryId : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      includeInternalCost: canSeeCost,
    });

    if (activeParam === 'false' || activeParam === '0') {
      list = list.filter((s) => !s.active);
    }

    const stats = unifiedStore.getStats({ includeOrders: Boolean(user && user.role !== 'CUSTOMER') });
    return ok(res, list, 'OK', 200, { stats, total: list.length });
  });

  // GET /api/services/:id -> single service (fee, SLA, active, required docs)
  app.get('/api/services/:id', (req: Request, res: Response) => {
    const user = resolveOptionalUser(req);
    const canSeeCost = Boolean(user && ['ADMIN', 'MANAGER', 'AUDITOR'].includes(user.role));
    const svc = unifiedStore.getServiceById(decodeURIComponent(req.params.id), canSeeCost);
    if (!svc) {
      return fail(res, 'Service not found.', 404);
    }
    return ok(res, svc);
  });

  // GET /api/stats -> live counts + live order/collection/due KPIs
  app.get('/api/stats', (req: Request, res: Response) => {
    const user = resolveOptionalUser(req) as ServerUser | null;
    const includeOrders = Boolean(user && ['ADMIN', 'MANAGER', 'STAFF', 'AUDITOR'].includes(user.role));
    const fromDate = typeof req.query.fromDate === 'string' ? req.query.fromDate : undefined;
    const toDate = typeof req.query.toDate === 'string' ? req.query.toDate : undefined;

    const stats = unifiedStore.getStats({
      includeOrders,
      fromDate,
      toDate,
    });
    return ok(res, stats);
  });

  // GET /api/slots?date=YYYY-MM-DD -> live slot availability
  app.get('/api/slots', (req: AuthedRequest, res: Response) => {
    const rawDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : getTodayIstDate();
    const serviceId =
      typeof req.query.serviceId === 'string' ? req.query.serviceId.trim() || undefined : undefined;
    const result = generateSlotsForDate(erp, date, new Date(), serviceId, true);
    return ok(res, {
      ...result,
      availableSlots: result.slots.filter((s) => s.status === 'AVAILABLE'),
      availableCount: result.slots.filter((s) => s.status === 'AVAILABLE').length,
    });
  });
}
