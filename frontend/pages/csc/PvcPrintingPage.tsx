import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Building2,
  CreditCard,
  Download,
  Edit3,
  History,
  IndianRupee,
  Layers,
  Lock,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Sliders,
  Trash2,
  UserCheck,
  Users,
  Wallet,
} from 'lucide-react';
import { calculateDiscountedBilling, DiscountType } from '../../../shared/billingDiscount';
import {
  PvcCardType,
  PvcOrder,
  PvcOrderItem,
  PvcRateHistoryEntry,
  PvcRateSlab,
  PvcReportKey,
  WholesaleShop,
} from '../../../shared/cscTypes';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { MobileNumberInput } from '../../components/MobileNumberInput';
import { ErpCustomerItem, UserProfile } from '../../modules/types';
import {
  CscPaymentMethodItem,
  CscReceiptPayload,
  PvcCustomerProfileSummary,
  PvcReportResult,
  WholesaleShopProfilePayload,
  cscApi,
} from '../../services/cscApi';
import { erpApi } from '../../services/erpApi';
import {
  saveNewCustomerToFirestore,
  subscribeCustomersFromFirestore,
} from '../../services/customerFirestore';
import {
  loadCachedCustomers,
  upsertCachedCustomer,
  upsertCachedCustomers,
} from '../../services/customerLocalCache';
import {
  deletePvcSlabFromFirestore,
  savePvcOrderToFirestore,
  savePvcRateHistoryToFirestore,
  savePvcSlabToFirestore,
  saveWholesaleShopToFirestore,
  subscribePvcOrdersFromFirestore,
  subscribePvcRateHistoryFromFirestore,
  subscribePvcSlabsFromFirestore,
  subscribeWholesaleShopsFromFirestore,
} from '../../services/cscFirestore';
import { useCloudSync } from '../../services/cloudSync';
import { useCompanyBranding } from '../../services/companyBranding';
import { formatDateIST, formatDateTimeIST, formatIndianMobile, formatINR } from '../../services/formatters';
import { CscReceiptPrintModal } from './CscReceiptPrintModal';
import { extractFriendlyErrorMessage } from '../../services/firebase';

interface PvcPrintingPageProps {
  currentUser: UserProfile;
  embedded?: boolean;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

type PvcTabKey =
  | 'orders'
  | 'slabs'
  | 'wholesale-rates'
  | 'shops'
  | 'profiles'
  | 'reports'
  | 'cards';

const PVC_REPORT_DEFINITIONS: Array<{ key: PvcReportKey; label: string; desc: string }> = [
  { key: 'daily-summary', label: '1. Daily Summary', desc: 'Date-wise orders, cards, billed, collected & due' },
  { key: 'mode-comparison', label: '2. Individual vs Wholesale', desc: 'Mode revenue share & average rate comparison' },
  { key: 'card-type-volume', label: '3. Card Type Volume', desc: 'Print volume & revenue per PVC card type' },
  { key: 'slab-utilization', label: '4. Rate Slab Utilization', desc: 'Slab & custom-rate tier breakdown' },
  { key: 'wholesale-ledger', label: '5. Wholesale Shop Ledger', desc: 'Partner shop credit, custom rates & due' },
  { key: 'individual-ledger', label: '6. Individual Ledger', desc: 'Walk-in / individual customer billing & dues' },
  { key: 'payment-discount-register', label: '7. Payments & Discounts', desc: 'Order discounts, reasons & collection register' },
  { key: 'delivery-pipeline', label: '8. Delivery Pipeline', desc: 'Pending, Printing, Ready & Delivered breakdown' },
];

function computeLocalPvcReport(
  reportKey: PvcReportKey,
  orders: PvcOrder[],
  shops: WholesaleShop[],
  slabs: PvcRateSlab[],
  filter: { fromDate?: string; toDate?: string; mode?: string }
): PvcReportResult {
  const from = filter.fromDate?.trim() || '';
  const to = filter.toDate?.trim() || '';
  const mode = filter.mode && filter.mode !== 'ALL' ? filter.mode : '';
  const filtered = orders.filter((o) => {
    if (mode && o.orderMode !== mode) return false;
    const d = (o.orderDate || o.createdAt || '').slice(0, 10);
    if (from && d && d < from) return false;
    if (to && d && d > to) return false;
    return true;
  });

  const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
  const summary = {
    totalOrders: filtered.length,
    totalCards: filtered.reduce((s, o) => s + (o.totalCards || 0), 0),
    totalRevenue: round2(filtered.reduce((s, o) => s + (o.grandTotal || 0), 0)),
    totalCollected: round2(filtered.reduce((s, o) => s + (o.totalPaid || 0), 0)),
    totalDue: round2(filtered.reduce((s, o) => s + (o.remainingDue || 0), 0)),
    totalDiscount: round2(filtered.reduce((s, o) => s + (o.discountAmount || 0), 0)),
  };

  const title = PVC_REPORT_DEFINITIONS.find((r) => r.key === reportKey)?.label || 'PVC Report';
  const generatedAt = new Date().toISOString();

  if (reportKey === 'daily-summary') {
    const byDate = new Map<string, { orders: number; cards: number; billed: number; paid: number; due: number; disc: number }>();
    for (const o of filtered) {
      const k = (o.orderDate || '').slice(0, 10) || 'Unknown';
      const cur = byDate.get(k) || { orders: 0, cards: 0, billed: 0, paid: 0, due: 0, disc: 0 };
      cur.orders += 1;
      cur.cards += o.totalCards || 0;
      cur.billed += o.grandTotal || 0;
      cur.paid += o.totalPaid || 0;
      cur.due += o.remainingDue || 0;
      cur.disc += o.discountAmount || 0;
      byDate.set(k, cur);
    }
    return {
      reportKey,
      title,
      generatedAt,
      summary,
      columns: ['Date', 'Orders', 'Cards', 'Discount (₹)', 'Billed (₹)', 'Collected (₹)', 'Pending Due (₹)'],
      rows: Array.from(byDate.entries())
        .sort(([a], [b]) => b.localeCompare(a))
        .map(([d, v]) => [d, v.orders, v.cards, round2(v.disc), round2(v.billed), round2(v.paid), round2(v.due)]),
    };
  }

  if (reportKey === 'mode-comparison') {
    const rows: Array<Array<string | number>> = (['INDIVIDUAL', 'WHOLESALE'] as const).map((m) => {
      const list = filtered.filter((o) => o.orderMode === m);
      const cards = list.reduce((s, o) => s + o.totalCards, 0);
      const billed = round2(list.reduce((s, o) => s + o.grandTotal, 0));
      const paid = round2(list.reduce((s, o) => s + o.totalPaid, 0));
      const due = round2(list.reduce((s, o) => s + o.remainingDue, 0));
      const avg = cards > 0 ? round2(billed / cards) : 0;
      return [m, list.length, cards, avg, billed, paid, due];
    });
    return {
      reportKey,
      title,
      generatedAt,
      summary,
      columns: ['Mode', 'Orders', 'Cards', 'Avg Rate/Card (₹)', 'Billed (₹)', 'Collected (₹)', 'Due (₹)'],
      rows,
    };
  }

  if (reportKey === 'card-type-volume') {
    const byType = new Map<string, { name: string; orders: number; qty: number; rev: number }>();
    for (const o of filtered) {
      for (const it of o.items) {
        const cur = byType.get(it.cardTypeId) || { name: it.cardTypeName, orders: 0, qty: 0, rev: 0 };
        cur.orders += 1;
        cur.qty += it.quantity;
        cur.rev += it.lineTotal;
        byType.set(it.cardTypeId, cur);
      }
    }
    return {
      reportKey,
      title,
      generatedAt,
      summary,
      columns: ['Card Type', 'Line Entries', 'Total Cards', 'Avg Rate (₹)', 'Line Revenue (₹)'],
      rows: Array.from(byType.values())
        .sort((a, b) => b.qty - a.qty)
        .map((v) => [v.name, v.orders, v.qty, v.qty > 0 ? round2(v.rev / v.qty) : 0, round2(v.rev)]),
    };
  }

  if (reportKey === 'slab-utilization') {
    const bySlab = new Map<string, { label: string; mode: string; rate: number; lines: number; cards: number; rev: number }>();
    for (const o of filtered) {
      for (const it of o.items) {
        const slab = slabs.find((s) => s.id === it.slabId);
        const key = `${o.orderMode}:${it.slabId}:${it.ratePerCard}`;
        const label =
          it.slabId === 'SHOP_CUSTOM'
            ? 'Wholesale Shop Custom Rate'
            : slab
            ? `${slab.minQty}–${slab.maxQty} Cards Slab`
            : it.slabId || 'Custom / Historical Slab';
        const cur = bySlab.get(key) || { label, mode: o.orderMode, rate: it.ratePerCard, lines: 0, cards: 0, rev: 0 };
        cur.lines += 1;
        cur.cards += it.quantity;
        cur.rev += it.lineTotal;
        bySlab.set(key, cur);
      }
    }
    return {
      reportKey,
      title,
      generatedAt,
      summary,
      columns: ['Mode', 'Slab / Rate Tier', 'Rate/Card (₹)', 'Lines', 'Cards', 'Revenue (₹)'],
      rows: Array.from(bySlab.values()).map((v) => [v.mode, v.label, v.rate, v.lines, v.cards, round2(v.rev)]),
    };
  }

  if (reportKey === 'wholesale-ledger') {
    const rows = shops.map((sh) => {
      const shOrders = filtered.filter((o) => o.shopId === sh.id);
      return [
        sh.shopCode,
        sh.shopName,
        sh.ownerName,
        formatIndianMobile(sh.mobile),
        sh.customRatePerCard !== null && sh.customRatePerCard !== undefined ? sh.customRatePerCard : 'Slab',
        sh.approvalStatus || 'Approved',
        shOrders.length,
        shOrders.reduce((s, o) => s + o.totalCards, 0),
        round2(shOrders.reduce((s, o) => s + o.grandTotal, 0)),
        round2(shOrders.reduce((s, o) => s + o.totalPaid, 0)),
        round2(shOrders.reduce((s, o) => s + o.remainingDue, 0)),
      ];
    });
    return {
      reportKey,
      title,
      generatedAt,
      summary,
      columns: ['Shop Code', 'Shop Name', 'Owner', 'Mobile', 'Rate', 'Status', 'Orders', 'Cards', 'Billed (₹)', 'Paid (₹)', 'Due (₹)'],
      rows,
    };
  }

  if (reportKey === 'individual-ledger') {
    const byCust = new Map<string, { name: string; mobile: string; pin: string; orders: number; cards: number; billed: number; paid: number; due: number }>();
    for (const o of filtered.filter((x) => x.orderMode === 'INDIVIDUAL')) {
      const key = `${(o.mobile || '').replace(/\D/g, '') || o.customerName}`;
      const cur = byCust.get(key) || {
        name: o.customerName,
        mobile: formatIndianMobile(o.mobile),
        pin: o.pinCode || '—',
        orders: 0,
        cards: 0,
        billed: 0,
        paid: 0,
        due: 0,
      };
      cur.orders += 1;
      cur.cards += o.totalCards;
      cur.billed += o.grandTotal;
      cur.paid += o.totalPaid;
      cur.due += o.remainingDue;
      byCust.set(key, cur);
    }
    return {
      reportKey,
      title,
      generatedAt,
      summary,
      columns: ['Customer', 'Mobile', 'PIN', 'Orders', 'Cards', 'Billed (₹)', 'Paid (₹)', 'Due (₹)'],
      rows: Array.from(byCust.values()).map((c) => [c.name, c.mobile, c.pin, c.orders, c.cards, round2(c.billed), round2(c.paid), round2(c.due)]),
    };
  }

  if (reportKey === 'payment-discount-register') {
    return {
      reportKey,
      title,
      generatedAt,
      summary,
      columns: ['Order ID', 'Date', 'Party', 'Mode', 'Subtotal (₹)', 'Discount (₹)', 'Discount Reason', 'Grand Total (₹)', 'Paid (₹)', 'Due (₹)'],
      rows: filtered.map((o) => [
        o.orderId,
        o.orderDate,
        o.shopName || o.customerName,
        o.orderMode,
        round2(o.subtotalAmount ?? o.grandTotal + (o.discountAmount || 0)),
        round2(o.discountAmount || 0),
        o.discountReason || '—',
        round2(o.grandTotal),
        round2(o.totalPaid),
        round2(o.remainingDue),
      ]),
    };
  }

  // delivery-pipeline
  const stages: Array<PvcOrder['deliveryStatus']> = ['Pending', 'Printing', 'Ready for Delivery', 'Delivered', 'Cancelled'];
  return {
    reportKey,
    title,
    generatedAt,
    summary,
    columns: ['Delivery Stage', 'Orders', 'Total Cards', 'Billed (₹)', 'Remaining Due (₹)'],
    rows: stages.map((st) => {
      const list = filtered.filter((o) => o.deliveryStatus === st);
      return [
        st,
        list.length,
        list.reduce((s, o) => s + o.totalCards, 0),
        round2(list.reduce((s, o) => s + o.grandTotal, 0)),
        round2(list.reduce((s, o) => s + o.remainingDue, 0)),
      ];
    }),
  };
}

export const PvcPrintingPage: React.FC<PvcPrintingPageProps> = ({
  currentUser,
  embedded = false,
  onShowToast,
}) => {
  const [tab, setTab] = useState<PvcTabKey>('orders');
  const [loading, setLoading] = useState(true);
  const { companyProfile, maxDiscountPercent } = useCompanyBranding();

  const cloudSync = useCloudSync();
  const [cardTypes, setCardTypes] = useState<PvcCardType[]>([]);
  const [baseSlabs, setBaseSlabs] = useState<PvcRateSlab[]>([]);
  const [cloudSlabs, setCloudSlabs] = useState<PvcRateSlab[]>([]);
  const [deletedSlabIds, setDeletedSlabIds] = useState<string[]>([]);
  const [baseShops, setBaseShops] = useState<WholesaleShop[]>([]);
  const [cloudShops, setCloudShops] = useState<WholesaleShop[]>([]);
  const [baseOrders, setBaseOrders] = useState<PvcOrder[]>([]);
  const [cloudOrders, setCloudOrders] = useState<PvcOrder[]>([]);
  const [baseRateHistory, setBaseRateHistory] = useState<PvcRateHistoryEntry[]>([]);
  const [cloudRateHistory, setCloudRateHistory] = useState<PvcRateHistoryEntry[]>([]);
  const [paymentMethods, setPaymentMethods] = useState<CscPaymentMethodItem[]>([]);
  const [apiProfiles, setApiProfiles] = useState<PvcCustomerProfileSummary[]>([]);

  const slabs = useMemo(() => {
    const map = new Map<string, PvcRateSlab>();
    for (const s of baseSlabs) map.set(s.id, s);
    for (const s of cloudSlabs) map.set(s.id, s);
    for (const delId of deletedSlabIds) map.delete(delId);
    return Array.from(map.values());
  }, [baseSlabs, cloudSlabs, deletedSlabIds]);

  const shops = useMemo(() => {
    const map = new Map<string, WholesaleShop>();
    for (const s of baseShops) map.set(s.id, s);
    for (const s of cloudShops) map.set(s.id, s);
    return Array.from(map.values());
  }, [baseShops, cloudShops]);

  const orders = useMemo(() => {
    const map = new Map<string, PvcOrder>();
    for (const o of baseOrders) map.set(o.orderId, o);
    for (const o of cloudOrders) map.set(o.orderId, o);
    return Array.from(map.values()).sort((a, b) =>
      String(b.createdAt || b.orderDate || '').localeCompare(String(a.createdAt || a.orderDate || ''))
    );
  }, [baseOrders, cloudOrders]);

  const rateHistory = useMemo(() => {
    const map = new Map<string, PvcRateHistoryEntry>();
    for (const h of baseRateHistory) map.set(h.id, h);
    for (const h of cloudRateHistory) map.set(h.id, h);
    return Array.from(map.values()).sort((a, b) =>
      String(b.changedAt || '').localeCompare(String(a.changedAt || ''))
    );
  }, [baseRateHistory, cloudRateHistory]);

  const isAdmin = currentUser.role === 'ADMIN';
  const canEditSlabs = isAdmin || Boolean(currentUser.permissions?.['csc.rateEdit']);

  // Main Customer Profile directory for INDIVIDUAL auto-lookup & linking
  const [mainCustomers, setMainCustomers] = useState<ErpCustomerItem[]>(() =>
    loadCachedCustomers().filter((c) => !c.deletedAt && !c.isArchived)
  );
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
  const [lookupField, setLookupField] = useState<'name' | 'mobile' | null>(null);
  const [debouncedLookupQuery, setDebouncedLookupQuery] = useState('');

  // New Order Builder State
  const [orderMode, setOrderMode] = useState<'INDIVIDUAL' | 'WHOLESALE'>('INDIVIDUAL');
  const [custName, setCustName] = useState('');
  const [custMobile, setCustMobile] = useState('');
  const [selectedShopId, setSelectedShopId] = useState('');
  const [orderAddress, setOrderAddress] = useState('');
  const [orderCountry, setOrderCountry] = useState('India');
  const [orderPinCode, setOrderPinCode] = useState('');
  const [draftLines, setDraftLines] = useState<Array<{ cardTypeId: string; quantity: number }>>([
    { cardTypeId: 'PVC-01', quantity: 1 },
  ]);
  const [discountType, setDiscountType] = useState<DiscountType>('FLAT');
  const [discountValue, setDiscountValue] = useState('0');
  const [discountReason, setDiscountReason] = useState('');
  const [quoteItems, setQuoteItems] = useState<PvcOrderItem[]>([]);
  const [quoteSubtotal, setQuoteSubtotal] = useState(0);
  const [quoteDiscount, setQuoteDiscount] = useState(0);
  const [quoteGrandTotal, setQuoteGrandTotal] = useState(0);
  const [quoteMeta, setQuoteMeta] = useState<{
    totalCards: number;
    appliedRateType?: PvcOrder['appliedRateType'];
    appliedRatePerCard?: number;
    appliedSlabRange?: string | null;
  } | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [advancePayment, setAdvancePayment] = useState('0');
  const [paymentMethod, setPaymentMethod] = useState('Cash');
  const [paymentReference, setPaymentReference] = useState('');
  const [orderRemarks, setOrderRemarks] = useState('');
  const [submittingOrder, setSubmittingOrder] = useState(false);

  // Order List Filter
  const [ordersFilterMode, setOrdersFilterMode] = useState<'ALL' | 'INDIVIDUAL' | 'WHOLESALE'>('ALL');
  const [ordersSearch, setOrdersSearch] = useState('');

  // Slab Form (supports Create & Edit)
  const [editingSlabId, setEditingSlabId] = useState<string | null>(null);
  const [slabMode, setSlabMode] = useState<'INDIVIDUAL' | 'WHOLESALE'>('INDIVIDUAL');
  const [slabMin, setSlabMin] = useState('1');
  const [slabMax, setSlabMax] = useState('50');
  const [slabRate, setSlabRate] = useState('');
  const [slabReason, setSlabReason] = useState('');
  const [savingSlab, setSavingSlab] = useState(false);

  // Wholesale Shop Rate Control (Admin tab)
  const [shopRateDrafts, setShopRateDrafts] = useState<
    Record<string, { rate: string; approvalStatus: NonNullable<WholesaleShop['approvalStatus']>; reason: string }>
  >({});
  const [savingShopRateId, setSavingShopRateId] = useState<string | null>(null);

  // Shop Modal (Create & Edit) & Profile
  const [shopModalOpen, setShopModalOpen] = useState(false);
  const [editingShop, setEditingShop] = useState<WholesaleShop | null>(null);
  const [shopName, setShopName] = useState('');
  const [shopOwner, setShopOwner] = useState('');
  const [shopMobile, setShopMobile] = useState('');
  const [shopWhatsapp, setShopWhatsapp] = useState('');
  const [shopAltMobile, setShopAltMobile] = useState('');
  const [shopAddress, setShopAddress] = useState('');
  const [shopCountry, setShopCountry] = useState('India');
  const [shopPinCode, setShopPinCode] = useState('');
  const [shopGstNumber, setShopGstNumber] = useState('');
  const [shopRegDate, setShopRegDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [shopCustomRate, setShopCustomRate] = useState('');
  const [shopApprovalStatus, setShopApprovalStatus] = useState<'Approved' | 'Pending' | 'Suspended'>('Approved');
  const [shopRemarks, setShopRemarks] = useState('');
  const [savingShop, setSavingShop] = useState(false);
  const [shopError, setShopError] = useState<string | null>(null);
  const [shopProfile, setShopProfile] = useState<WholesaleShopProfilePayload | null>(null);

  // Customer Profiles Tab
  const [profileModeFilter, setProfileModeFilter] = useState<'ALL' | 'INDIVIDUAL' | 'WHOLESALE'>('ALL');
  const [profileSearch, setProfileSearch] = useState('');
  const [selectedCustomerProfile, setSelectedCustomerProfile] = useState<PvcCustomerProfileSummary | null>(null);

  // Reports Tab (All 8 Reports)
  const [activeReportKey, setActiveReportKey] = useState<PvcReportKey>('daily-summary');
  const [reportFromDate, setReportFromDate] = useState('');
  const [reportToDate, setReportToDate] = useState('');
  const [reportModeFilter, setReportModeFilter] = useState<'ALL' | 'INDIVIDUAL' | 'WHOLESALE'>('ALL');
  const [reportData, setReportData] = useState<PvcReportResult | null>(null);
  const [loadingReport, setLoadingReport] = useState(false);

  // Card Type Modal
  const [newCardName, setNewCardName] = useState('');
  const [newCardDesc, setNewCardDesc] = useState('');

  // Collect Payment & Receipt Preview
  const [payOrder, setPayOrder] = useState<PvcOrder | null>(null);
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState('Cash');
  const [payRef, setPayRef] = useState('');
  const [savingPayment, setSavingPayment] = useState(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [receiptPreview, setReceiptPreview] = useState<CscReceiptPayload | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [ctRes, slRes, shRes, ordRes, pmRes, histRes, profRes] = await Promise.all([
        cscApi.getPvcCardTypes(),
        cscApi.getPvcSlabs(),
        cscApi.getWholesaleShops(),
        cscApi.getPvcOrders(),
        cscApi.getPaymentMethods(),
        cscApi.getPvcRateHistory().catch(() => ({ data: [] as PvcRateHistoryEntry[] })),
        cscApi.getPvcCustomerProfiles().catch(() => ({ data: [] as PvcCustomerProfileSummary[] })),
      ]);
      setCardTypes(ctRes.data);
      setBaseSlabs(slRes.data);
      setBaseShops(shRes.data);
      setBaseOrders(ordRes.data);
      setPaymentMethods(pmRes.data);
      setBaseRateHistory(histRes.data);
      setApiProfiles(profRes.data);
      if (ctRes.data.length > 0 && draftLines.length === 1 && !ctRes.data.some((c) => c.id === draftLines[0].cardTypeId)) {
        setDraftLines([{ cardTypeId: ctRes.data[0].id, quantity: 1 }]);
      }
    } catch (err) {
      onShowToast('error', 'Failed to load PVC module', extractFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [onShowToast]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const activeSessionUid =
    cloudSync.sessionUserId || currentUser.firebaseUid || currentUser.userId || null;

  useEffect(() => {
    if (!activeSessionUid) return;
    const unsubSlabs = subscribePvcSlabsFromFirestore((items) => setCloudSlabs(items));
    const unsubShops = subscribeWholesaleShopsFromFirestore((items) => setCloudShops(items));
    const unsubOrders = subscribePvcOrdersFromFirestore((items) => setCloudOrders(items));
    const unsubHistory = subscribePvcRateHistoryFromFirestore((items) => setCloudRateHistory(items));
    const unsubCustomers = subscribeCustomersFromFirestore((items) => {
      const nonArchived = items.filter((c) => !c.deletedAt && !c.isArchived);
      setMainCustomers(nonArchived);
      upsertCachedCustomers(nonArchived);
    });
    return () => {
      unsubSlabs();
      unsubShops();
      unsubOrders();
      unsubHistory();
      unsubCustomers();
    };
  }, [activeSessionUid]);

  // Ensure Main Customer Profile cache is also hydrated from API
  useEffect(() => {
    erpApi
      .listCustomers({ compact: true, includeDeleted: false })
      .then((res) => {
        if (Array.isArray(res.data) && res.data.length > 0) {
          const nonArchived = res.data.filter((c) => !c.deletedAt && !c.isArchived);
          setMainCustomers((prev) => {
            const byId = new Map<string, ErpCustomerItem>();
            for (const c of prev) byId.set(c.customerId, c);
            for (const c of nonArchived) byId.set(c.customerId, c);
            return Array.from(byId.values());
          });
        }
      })
      .catch(() => {});
  }, []);

  // Debounce live lookup query for INDIVIDUAL customer search
  useEffect(() => {
    const raw =
      lookupField === 'mobile'
        ? custMobile.replace(/\D/g, '').slice(-10)
        : lookupField === 'name'
        ? custName.trim()
        : '';
    const timer = window.setTimeout(() => {
      setDebouncedLookupQuery(raw);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [lookupField, custName, custMobile]);

  const customerLookupMatches = useMemo(() => {
    if (orderMode !== 'INDIVIDUAL' || !lookupField) return [];
    const q = debouncedLookupQuery.trim().toLowerCase();
    const qDigits = q.replace(/\D/g, '');
    return mainCustomers
      .filter((c) => {
        if (c.deletedAt || c.isArchived) return false;
        if (q.length < 2) return true;
        const mobDigits = String(c.mobile || '').replace(/\D/g, '').slice(-10);
        if (qDigits.length >= 2 && mobDigits.includes(qDigits)) return true;
        return (
          c.fullName.toLowerCase().includes(q) ||
          c.customerId.toLowerCase().includes(q) ||
          (c.village || '').toLowerCase().includes(q) ||
          (c.pinCode || '').toLowerCase().includes(q)
        );
      })
      .slice(0, 10);
  }, [orderMode, lookupField, debouncedLookupQuery, mainCustomers]);

  const matchedCustomerByIdOrMobile = useMemo(() => {
    if (selectedCustomerId) {
      return mainCustomers.find((c) => c.customerId === selectedCustomerId) || null;
    }
    const mobDigits = custMobile.replace(/\D/g, '').slice(-10);
    if (mobDigits.length === 10) {
      return (
        mainCustomers.find(
          (c) => String(c.mobile || '').replace(/\D/g, '').slice(-10) === mobDigits
        ) || null
      );
    }
    return null;
  }, [selectedCustomerId, custMobile, mainCustomers]);

  const handleSelectMainCustomer = (c: ErpCustomerItem) => {
    const normMob = String(c.mobile || '').replace(/\D/g, '').slice(-10);
    setSelectedCustomerId(c.customerId);
    setCustName(c.fullName || c.name || '');
    setCustMobile(normMob || String(c.mobile || ''));
    setOrderAddress(c.presentAddress || c.village || '');
    setOrderPinCode(String(c.pinCode || '').replace(/\D/g, '').slice(0, 6));
    setOrderCountry(c.country || 'India');
    setLookupField(null);
  };

  // Seed draft shop rate inputs whenever shops update
  useEffect(() => {
    setShopRateDrafts((prev) => {
      const next = { ...prev };
      for (const s of shops) {
        if (!next[s.id]) {
          next[s.id] = {
            rate: s.customRatePerCard !== null && s.customRatePerCard !== undefined ? String(s.customRatePerCard) : '',
            approvalStatus: s.approvalStatus || 'Approved',
            reason: '',
          };
        }
      }
      return next;
    });
  }, [shops]);

  const selectedShop = useMemo(
    () => shops.find((s) => s.id === selectedShopId) || null,
    [shops, selectedShopId]
  );

  // Combined-quantity local quote matching server/cscStore.ts (with shop custom rate + Flat/Percent discount)
  const computeLocalQuote = useCallback(
    (
      mode: 'INDIVIDUAL' | 'WHOLESALE',
      lines: Array<{ cardTypeId: string; quantity: number }>,
      shopIdParam?: string,
      discTypeParam: DiscountType = 'FLAT',
      discValParam = 0
    ) => {
      const shop = mode === 'WHOLESALE' && shopIdParam ? shops.find((s) => s.id === shopIdParam) : undefined;
      const validLines = lines
        .map((l) => ({
          cardTypeId: l.cardTypeId,
          qty: Math.max(0, Math.round(Number(l.quantity || 0))),
        }))
        .filter((l) => l.qty > 0);
      if (validLines.length === 0) return null;

      const totalCards = validLines.reduce((sum, l) => sum + l.qty, 0);
      const useShopCustomRate =
        mode === 'WHOLESALE' &&
        shop &&
        shop.customRatePerCard !== null &&
        shop.customRatePerCard !== undefined &&
        Number(shop.customRatePerCard) >= 0;

      const matchedSlab = useShopCustomRate
        ? null
        : slabs.find(
            (s) => s.mode === mode && s.active && totalCards >= s.minQty && totalCards <= s.maxQty
          );
      if (!useShopCustomRate && !matchedSlab) return null;

      const appliedRatePerCard = useShopCustomRate
        ? Number(shop!.customRatePerCard)
        : matchedSlab!.ratePerCard;
      const appliedSlabId = useShopCustomRate ? 'SHOP_CUSTOM' : matchedSlab!.id;

      const items: PvcOrderItem[] = validLines.map((l, idx) => {
        const ct = cardTypes.find((c) => c.id === l.cardTypeId);
        return {
          lineId: `PVCL-${Date.now().toString(36).toUpperCase()}-${idx + 1}`,
          cardTypeId: l.cardTypeId,
          cardTypeName: ct?.name || l.cardTypeId,
          quantity: l.qty,
          ratePerCard: appliedRatePerCard,
          lineTotal: Math.round((appliedRatePerCard * l.qty + Number.EPSILON) * 100) / 100,
          slabId: appliedSlabId,
        };
      });

      const subtotalAmount = Math.round((items.reduce((sum, i) => sum + i.lineTotal, 0) + Number.EPSILON) * 100) / 100;
      const billing = calculateDiscountedBilling({
        subtotal: subtotalAmount,
        discountType: discTypeParam,
        discountValue: discValParam,
        maxDiscountPercent,
      });

      return {
        items,
        totalCards,
        appliedRateType: (
          mode === 'INDIVIDUAL'
            ? 'INDIVIDUAL_SLAB'
            : useShopCustomRate
            ? 'SHOP_CUSTOM_RATE'
            : 'WHOLESALE_SLAB'
        ) as PvcOrder['appliedRateType'],
        appliedRatePerCard,
        appliedSlab: matchedSlab
          ? {
              id: matchedSlab.id,
              mode: matchedSlab.mode,
              minQty: matchedSlab.minQty,
              maxQty: matchedSlab.maxQty,
              ratePerCard: matchedSlab.ratePerCard,
            }
          : null,
        appliedSlabRange: matchedSlab ? `${matchedSlab.minQty}-${matchedSlab.maxQty}` : null,
        subtotalAmount: billing.subtotal,
        discountType: billing.discountType,
        discountValue: billing.discountValue,
        discountAmount: billing.discountAmount,
        grandTotal: billing.netPayable,
        exceedsMaxCap: billing.exceedsMaxCap,
        effectiveDiscountPercent: billing.effectiveDiscountPercent,
      };
    },
    [cardTypes, slabs, shops, maxDiscountPercent]
  );

  // Live Quote Preview whenever orderMode, selectedShopId, discountType, discountValue, or draftLines change
  useEffect(() => {
    const valid = draftLines.filter((l) => l.cardTypeId && l.quantity > 0);
    const discVal = Math.max(0, Number(discountValue || 0)) || 0;
    if (valid.length === 0) {
      setQuoteItems([]);
      setQuoteSubtotal(0);
      setQuoteDiscount(0);
      setQuoteGrandTotal(0);
      setQuoteMeta(null);
      setQuoteError(null);
      return;
    }
    if (orderMode === 'WHOLESALE' && selectedShop && selectedShop.approvalStatus && selectedShop.approvalStatus !== 'Approved') {
      setQuoteMeta(null);
      setQuoteError(`Selected shop (${selectedShop.shopName}) is currently "${selectedShop.approvalStatus}". Admin must set status to Approved before creating orders.`);
      return;
    }
    const localPreview = computeLocalQuote(orderMode, valid, selectedShopId || undefined, discountType, discVal);
    if (localPreview?.exceedsMaxCap) {
      setQuoteItems(localPreview.items);
      setQuoteSubtotal(localPreview.subtotalAmount);
      setQuoteDiscount(localPreview.discountAmount);
      setQuoteGrandTotal(localPreview.grandTotal);
      setQuoteMeta({
        totalCards: localPreview.totalCards,
        appliedRateType: localPreview.appliedRateType,
        appliedRatePerCard: localPreview.appliedRatePerCard,
        appliedSlabRange: localPreview.appliedSlabRange,
      });
      setQuoteError(`Discount (${localPreview.effectiveDiscountPercent}%) exceeds configured cap (${maxDiscountPercent}%).`);
      return;
    }
    cscApi
      .quotePvc(
        orderMode,
        valid,
        orderMode === 'WHOLESALE' ? selectedShopId || undefined : undefined,
        undefined,
        discountType,
        discVal
      )
      .then((res) => {
        setQuoteItems(res.data.items);
        setQuoteSubtotal(res.data.subtotalAmount ?? res.data.grandTotal);
        setQuoteDiscount(res.data.discountAmount ?? 0);
        setQuoteGrandTotal(res.data.grandTotal);
        setQuoteMeta({
          totalCards: res.data.totalCards,
          appliedRateType: res.data.appliedRateType,
          appliedRatePerCard: res.data.appliedRatePerCard ?? res.data.items[0]?.ratePerCard,
          appliedSlabRange:
            res.data.appliedSlabRange ??
            (res.data.appliedSlab ? `${res.data.appliedSlab.minQty}-${res.data.appliedSlab.maxQty}` : null),
        });
        setQuoteError(null);
      })
      .catch((err) => {
        if (localPreview) {
          setQuoteItems(localPreview.items);
          setQuoteSubtotal(localPreview.subtotalAmount);
          setQuoteDiscount(localPreview.discountAmount);
          setQuoteGrandTotal(localPreview.grandTotal);
          setQuoteMeta({
            totalCards: localPreview.totalCards,
            appliedRateType: localPreview.appliedRateType,
            appliedRatePerCard: localPreview.appliedRatePerCard,
            appliedSlabRange: localPreview.appliedSlabRange,
          });
          setQuoteError(null);
          return;
        }
        setQuoteItems([]);
        setQuoteSubtotal(0);
        setQuoteDiscount(0);
        setQuoteGrandTotal(0);
        setQuoteMeta(null);
        setQuoteError(err instanceof Error ? err.message : 'No matching slab configured.');
      });
  }, [orderMode, draftLines, selectedShopId, selectedShop, discountType, discountValue, maxDiscountPercent, slabs, computeLocalQuote]);

  const individualSlabs = useMemo(
    () => slabs.filter((s) => s.mode === 'INDIVIDUAL').sort((a, b) => a.minQty - b.minQty),
    [slabs]
  );
  const wholesaleSlabs = useMemo(
    () => slabs.filter((s) => s.mode === 'WHOLESALE').sort((a, b) => a.minQty - b.minQty),
    [slabs]
  );

  const filteredOrders = useMemo(() => {
    const q = ordersSearch.trim().toLowerCase();
    return orders.filter((o) => {
      if (ordersFilterMode !== 'ALL' && o.orderMode !== ordersFilterMode) return false;
      if (!q) return true;
      return (
        o.orderId.toLowerCase().includes(q) ||
        o.customerName.toLowerCase().includes(q) ||
        (o.shopName || '').toLowerCase().includes(q) ||
        o.mobile.toLowerCase().includes(q) ||
        (o.pinCode || '').toLowerCase().includes(q)
      );
    });
  }, [orders, ordersFilterMode, ordersSearch]);

  const customerProfiles = useMemo<PvcCustomerProfileSummary[]>(() => {
    if (apiProfiles.length > 0 && orders.length <= baseOrders.length && shops.length <= baseShops.length) {
      return apiProfiles;
    }
    const map = new Map<string, PvcCustomerProfileSummary>();
    for (const sh of shops) {
      map.set(`SHOP:${sh.id}`, {
        profileKey: `SHOP:${sh.id}`,
        orderMode: 'WHOLESALE',
        shopId: sh.id,
        shopCode: sh.shopCode,
        displayName: sh.shopName,
        ownerName: sh.ownerName,
        mobile: sh.mobile,
        whatsapp: sh.whatsapp || sh.mobile,
        address: sh.address,
        country: sh.country || 'India',
        pinCode: sh.pinCode,
        gstNumber: sh.gstNumber,
        customRatePerCard: sh.customRatePerCard ?? null,
        approvalStatus: sh.approvalStatus || 'Approved',
        totalOrders: 0,
        totalCards: 0,
        totalDiscount: 0,
        totalBilled: 0,
        totalPaid: 0,
        pendingDue: 0,
        lastOrderDate: '',
        orders: [],
      });
    }
    for (const o of orders) {
      const key = o.shopId
        ? `SHOP:${o.shopId}`
        : `IND:${(o.mobile || '').replace(/\D/g, '') || o.customerName.trim().toLowerCase()}`;
      const existing = map.get(key);
      if (existing) {
        existing.totalOrders += 1;
        existing.totalCards += o.totalCards || 0;
        existing.totalDiscount += o.discountAmount || 0;
        existing.totalBilled += o.grandTotal || 0;
        existing.totalPaid += o.totalPaid || 0;
        existing.pendingDue += o.remainingDue || 0;
        if (!existing.lastOrderDate || (o.orderDate || '') > existing.lastOrderDate) {
          existing.lastOrderDate = o.orderDate || '';
        }
        existing.orders.push(o);
      } else {
        map.set(key, {
          profileKey: key,
          orderMode: o.orderMode,
          customerId: o.customerId,
          shopId: o.shopId,
          displayName: o.shopName || o.customerName,
          ownerName: o.shopOwnerName,
          mobile: o.mobile,
          address: o.address || '',
          country: o.country || 'India',
          pinCode: o.pinCode,
          totalOrders: 1,
          totalCards: o.totalCards || 0,
          totalDiscount: o.discountAmount || 0,
          totalBilled: o.grandTotal || 0,
          totalPaid: o.totalPaid || 0,
          pendingDue: o.remainingDue || 0,
          lastOrderDate: o.orderDate || '',
          orders: [o],
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => b.totalBilled - a.totalBilled);
  }, [apiProfiles, orders, baseOrders.length, shops, baseShops.length]);

  const filteredProfiles = useMemo(() => {
    const q = profileSearch.trim().toLowerCase();
    return customerProfiles.filter((p) => {
      if (profileModeFilter !== 'ALL' && p.orderMode !== profileModeFilter) return false;
      if (!q) return true;
      return (
        p.displayName.toLowerCase().includes(q) ||
        (p.ownerName || '').toLowerCase().includes(q) ||
        (p.shopCode || '').toLowerCase().includes(q) ||
        p.mobile.toLowerCase().includes(q) ||
        (p.pinCode || '').toLowerCase().includes(q)
      );
    });
  }, [customerProfiles, profileModeFilter, profileSearch]);

  const runPvcReport = useCallback(
    async (
      key: PvcReportKey = activeReportKey,
      from: string = reportFromDate,
      to: string = reportToDate,
      mode: 'ALL' | 'INDIVIDUAL' | 'WHOLESALE' = reportModeFilter
    ) => {
      setLoadingReport(true);
      try {
        const res = await cscApi.getPvcReport(key, {
          fromDate: from || undefined,
          toDate: to || undefined,
          mode: mode === 'ALL' ? undefined : mode,
        });
        setReportData(res.data);
      } catch {
        setReportData(
          computeLocalPvcReport(key, orders, shops, slabs, {
            fromDate: from,
            toDate: to,
            mode,
          })
        );
      } finally {
        setLoadingReport(false);
      }
    },
    [activeReportKey, reportFromDate, reportToDate, reportModeFilter, orders, shops, slabs]
  );

  useEffect(() => {
    if (tab === 'reports') {
      void runPvcReport(activeReportKey, reportFromDate, reportToDate, reportModeFilter);
    }
  }, [tab, activeReportKey, reportFromDate, reportToDate, reportModeFilter, runPvcReport]);

  const handleExportReportCsv = () => {
    if (!reportData) return;
    const escapeCell = (v: string | number) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csvLines = [
      reportData.columns.map(escapeCell).join(','),
      ...reportData.rows.map((r) => r.map(escapeCell).join(',')),
    ];
    const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `mun-pvc-${reportData.reportKey}-${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleCreateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (quoteError) {
      onShowToast('error', 'Order Validation', quoteError);
      return;
    }
    const cleanPin = orderPinCode.trim();
    if (cleanPin && !/^\d{6}$/.test(cleanPin)) {
      onShowToast('error', 'Invalid PIN Code', 'Indian PIN code must be exactly 6 digits.');
      return;
    }
    setSubmittingOrder(true);
    try {
      const validLines = draftLines.filter((l) => l.quantity > 0);
      const adv = Math.max(0, Number(advancePayment || 0));
      const discVal = Math.max(0, Number(discountValue || 0)) || 0;
      const localQuoteForBilling = computeLocalQuote(
        orderMode,
        validLines,
        selectedShopId || undefined,
        discountType,
        discVal
      );
      if (localQuoteForBilling?.exceedsMaxCap) {
        onShowToast(
          'error',
          'Discount Exceeds Limit',
          `Discount (${localQuoteForBilling.effectiveDiscountPercent}%) exceeds maximum allowed (${maxDiscountPercent}%).`
        );
        setSubmittingOrder(false);
        return;
      }

      const effectiveAddress = orderAddress.trim() || selectedShop?.address || '';
      const effectiveCountry = orderCountry.trim() || selectedShop?.country || 'India';
      const effectivePin = cleanPin || selectedShop?.pinCode || '';

      // In INDIVIDUAL mode: link matched customer or auto-upsert walk-in customer into Main Customer Profile
      let resolvedCustomerId = orderMode === 'INDIVIDUAL' ? selectedCustomerId || undefined : undefined;
      if (orderMode === 'INDIVIDUAL') {
        const normalized10 = custMobile.replace(/\D/g, '').slice(-10);
        const existingMatch =
          (resolvedCustomerId
            ? mainCustomers.find((c) => c.customerId === resolvedCustomerId)
            : undefined) ||
          (normalized10.length === 10
            ? mainCustomers.find(
                (c) => String(c.mobile || '').replace(/\D/g, '').slice(-10) === normalized10
              )
            : undefined);
        if (existingMatch) {
          resolvedCustomerId = existingMatch.customerId;
        } else if (custName.trim().length >= 2 && normalized10.length === 10) {
          const createdCustRes = await erpApi.createCustomer({
            fullName: custName.trim(),
            mobile: normalized10,
            whatsapp: normalized10,
            village: effectiveAddress.length >= 2 ? effectiveAddress : 'Walk-in Counter',
            presentAddress: effectiveAddress || 'Walk-in Counter',
            country: effectiveCountry || 'India',
            pinCode: effectivePin || undefined,
            segment: 'Individual',
          });
          const savedCust = await saveNewCustomerToFirestore(createdCustRes.data);
          upsertCachedCustomer(savedCust, { allowUntombstone: true });
          setMainCustomers((prev) => [
            savedCust,
            ...prev.filter((c) => c.customerId !== savedCust.customerId),
          ]);
          resolvedCustomerId = savedCust.customerId;
        }
      }

      const computedDiscAmount = localQuoteForBilling?.discountAmount ?? quoteDiscount;

      let createdOrder: PvcOrder;
      try {
        const res = await cscApi.createPvcOrder({
          orderMode,
          customerId: orderMode === 'INDIVIDUAL' ? resolvedCustomerId : undefined,
          customerName: orderMode === 'INDIVIDUAL' ? custName : undefined,
          mobile: orderMode === 'INDIVIDUAL' ? custMobile : undefined,
          shopId: orderMode === 'WHOLESALE' ? selectedShopId : undefined,
          address: effectiveAddress,
          country: effectiveCountry,
          pinCode: effectivePin || undefined,
          items: validLines,
          discountType,
          discountValue: discVal,
          discountAmount: computedDiscAmount,
          discountReason: computedDiscAmount > 0 ? discountReason.trim() || 'Counter Discount' : undefined,
          advancePayment: adv,
          paymentMethod,
          paymentReference,
          remarks: orderRemarks,
        });
        createdOrder = res.data;
      } catch (apiErr) {
        const apiMsg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
        const localQuote = localQuoteForBilling;
        const shopObj = orderMode === 'WHOLESALE' ? shops.find((s) => s.id === selectedShopId) : undefined;
        const canFallback =
          Boolean(localQuote) &&
          (orderMode === 'INDIVIDUAL' ? Boolean(custName.trim() && custMobile.trim().length >= 8) : Boolean(shopObj)) &&
          (apiMsg.includes('not found') ||
            apiMsg.includes('slab') ||
            apiMsg.includes('shop') ||
            apiMsg.includes('404'));
        if (!canFallback || !localQuote) throw apiErr;
        const nowIso = new Date().toISOString();
        const orderId = `PVC-${Date.now().toString(36).toUpperCase()}`;
        const paidNow = Math.min(localQuote.grandTotal, adv);
        const remainingDue = Math.max(0, localQuote.grandTotal - paidNow);
        const partyName = shopObj ? shopObj.ownerName : custName.trim();
        const partyMobile = shopObj ? shopObj.mobile : custMobile.trim();
        createdOrder = {
          id: orderId,
          orderId,
          orderMode,
          customerId: orderMode === 'INDIVIDUAL' ? resolvedCustomerId : undefined,
          customerName: partyName,
          mobile: partyMobile,
          shopId: shopObj?.id,
          shopName: shopObj?.shopName,
          shopOwnerName: shopObj?.ownerName,
          address: effectiveAddress,
          country: effectiveCountry,
          pinCode: effectivePin || undefined,
          items: localQuote.items,
          totalCards: localQuote.totalCards,
          subtotalAmount: localQuote.subtotalAmount,
          discountType: localQuote.discountType,
          discountValue: localQuote.discountValue,
          discountAmount: localQuote.discountAmount,
          discountReason: localQuote.discountAmount > 0 ? discountReason.trim() || 'Counter Discount' : undefined,
          appliedRateType:
            localQuote.items[0]?.slabId === 'SHOP_CUSTOM'
              ? 'SHOP_CUSTOM_RATE'
              : orderMode === 'WHOLESALE'
              ? 'WHOLESALE_SLAB'
              : 'INDIVIDUAL_SLAB',
          grandTotal: localQuote.grandTotal,
          advancePayment: paidNow,
          additionalPayments: 0,
          totalPaid: paidNow,
          remainingDue,
          paymentStatus: paidNow >= localQuote.grandTotal ? 'Paid' : paidNow > 0 ? 'Partial' : 'Unpaid',
          deliveryStatus: 'Pending',
          orderDate: nowIso.slice(0, 10),
          operatorId: currentUser.userId,
          operatorName: currentUser.fullName,
          remarks: orderRemarks,
          payments:
            paidNow > 0
              ? [
                  {
                    receiptNumber: `PVCR-${Date.now().toString(36).toUpperCase()}`,
                    orderId,
                    orderType: 'PVC_ORDER',
                    customerId: shopObj?.id || resolvedCustomerId || `WALKIN-${partyMobile.slice(-4)}`,
                    customerName: shopObj?.shopName || partyName,
                    mobile: partyMobile,
                    amount: paidNow,
                    paymentType: paidNow >= localQuote.grandTotal ? 'Full' : 'Advance',
                    paymentMethod,
                    paymentReference,
                    paymentDate: nowIso.slice(0, 10),
                    operatorId: currentUser.userId,
                    operatorName: currentUser.fullName,
                    remarks: orderRemarks,
                    reprintCount: 0,
                    createdAt: nowIso,
                  },
                ]
              : [],
          createdAt: nowIso,
          updatedAt: nowIso,
        };
      }

      const savedOrder = await savePvcOrderToFirestore(createdOrder);
      setCloudOrders((prev) => [savedOrder, ...prev.filter((o) => o.orderId !== savedOrder.orderId)]);
      onShowToast(
        'success',
        'PVC Order Created & Synced',
        `${savedOrder.orderId} · Total ${formatINR(savedOrder.grandTotal)}`
      );
      setSelectedCustomerId(null);
      setLookupField(null);
      setCustName('');
      setCustMobile('');
      setOrderPinCode('');
      setOrderAddress('');
      setDiscountType('FLAT');
      setDiscountValue('0');
      setDiscountReason('');
      setAdvancePayment('0');
      setPaymentReference('');
      setOrderRemarks('');
      void loadAll();
    } catch (err) {
      onShowToast('error', 'Order Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSubmittingOrder(false);
    }
  };

  const handleSaveSlab = async (e: React.FormEvent) => {
    e.preventDefault();
    const minQty = Number(slabMin);
    const maxQty = Number(slabMax);
    const ratePerCard = Number(slabRate);
    if (!Number.isInteger(minQty) || !Number.isInteger(maxQty) || minQty < 1 || maxQty < minQty) {
      onShowToast('error', 'Invalid Range', 'Min Qty must be >= 1 and Max Qty must be >= Min Qty.');
      return;
    }
    if (!Number.isFinite(ratePerCard) || ratePerCard < 0) {
      onShowToast('error', 'Invalid Rate', 'Rate per card must be 0 or greater.');
      return;
    }
    const overlap = slabs.find(
      (s) =>
        s.id !== editingSlabId &&
        s.mode === slabMode &&
        s.active &&
        !(maxQty < s.minQty || minQty > s.maxQty)
    );
    if (overlap) {
      onShowToast(
        'error',
        'Overlapping Slab Range',
        `Range ${minQty}–${maxQty} overlaps existing ${slabMode} slab (${overlap.minQty}–${overlap.maxQty} Cards @ ₹${overlap.ratePerCard}).`
      );
      return;
    }

    setSavingSlab(true);
    try {
      const existingSlab = editingSlabId ? slabs.find((s) => s.id === editingSlabId) : undefined;
      const reason = slabReason.trim() || (editingSlabId ? 'Slab rate/range updated' : 'New PVC slab configured');
      let savedData: PvcRateSlab;
      try {
        const res = await cscApi.savePvcSlab({
          id: editingSlabId || undefined,
          mode: slabMode,
          minQty,
          maxQty,
          ratePerCard,
          active: true,
          reason,
        });
        savedData = res.data;
      } catch (apiErr) {
        const msg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
        if (!msg.includes('not found') && !msg.includes('404')) throw apiErr;
        savedData = {
          id: editingSlabId || `SLAB-${slabMode === 'WHOLESALE' ? 'W' : 'I'}-${Date.now().toString(36).toUpperCase()}`,
          mode: slabMode,
          minQty,
          maxQty,
          ratePerCard,
          active: true,
          createdAt: existingSlab?.createdAt || new Date().toISOString(),
          updatedBy: currentUser.userId,
          updatedAt: new Date().toISOString(),
        };
      }

      const savedSlab = await savePvcSlabToFirestore(savedData);
      const historyEntry: PvcRateHistoryEntry = {
        id: `PVCRH-${Date.now().toString(36).toUpperCase()}`,
        targetType: slabMode === 'INDIVIDUAL' ? 'INDIVIDUAL_SLAB' : 'WHOLESALE_SLAB',
        targetId: savedSlab.id,
        label: `${slabMode} ${savedSlab.minQty}–${savedSlab.maxQty} Cards`,
        oldRate: existingSlab?.ratePerCard ?? null,
        newRate: savedSlab.ratePerCard,
        oldRange: existingSlab ? `${existingSlab.minQty}–${existingSlab.maxQty}` : undefined,
        newRange: `${savedSlab.minQty}–${savedSlab.maxQty}`,
        reason,
        adminId: currentUser.userId,
        changedAt: new Date().toISOString(),
      };
      await savePvcRateHistoryToFirestore(historyEntry);

      setDeletedSlabIds((prev) => prev.filter((id) => id !== savedSlab.id));
      setCloudSlabs((prev) => [...prev.filter((s) => s.id !== savedSlab.id), savedSlab]);
      setCloudRateHistory((prev) => [historyEntry, ...prev.filter((h) => h.id !== historyEntry.id)]);
      onShowToast('success', editingSlabId ? `${slabMode} Slab Updated` : `${slabMode} Slab Saved & Synced`);
      setEditingSlabId(null);
      setSlabRate('');
      setSlabReason('');
      void loadAll();
    } catch (err) {
      onShowToast('error', 'Slab Validation Error', extractFriendlyErrorMessage(err));
    } finally {
      setSavingSlab(false);
    }
  };

  const handleDeleteSlab = async (id: string) => {
    try {
      await cscApi.deletePvcSlab(id).catch(() => null);
      await deletePvcSlabFromFirestore(id);
      setDeletedSlabIds((prev) => Array.from(new Set([...prev, id])));
      setCloudSlabs((prev) => prev.filter((s) => s.id !== id));
      if (editingSlabId === id) {
        setEditingSlabId(null);
        setSlabRate('');
      }
      onShowToast('info', 'Slab Deleted from Cloud & Server');
      void loadAll();
    } catch (err) {
      onShowToast('error', 'Delete Failed', extractFriendlyErrorMessage(err));
    }
  };

  const openShopModal = (shopToEdit?: WholesaleShop) => {
    setShopError(null);
    if (shopToEdit) {
      setEditingShop(shopToEdit);
      setShopName(shopToEdit.shopName);
      setShopOwner(shopToEdit.ownerName);
      setShopMobile(shopToEdit.mobile);
      setShopWhatsapp(shopToEdit.whatsapp || shopToEdit.mobile);
      setShopAltMobile(shopToEdit.altMobile || '');
      setShopAddress(shopToEdit.address);
      setShopCountry(shopToEdit.country || 'India');
      setShopPinCode(shopToEdit.pinCode || '');
      setShopGstNumber(shopToEdit.gstNumber || '');
      setShopRegDate(shopToEdit.registrationDate || new Date().toISOString().slice(0, 10));
      setShopCustomRate(
        shopToEdit.customRatePerCard !== null && shopToEdit.customRatePerCard !== undefined
          ? String(shopToEdit.customRatePerCard)
          : ''
      );
      setShopApprovalStatus(shopToEdit.approvalStatus || 'Approved');
      setShopRemarks(shopToEdit.remarks || '');
    } else {
      setEditingShop(null);
      setShopName('');
      setShopOwner('');
      setShopMobile('');
      setShopWhatsapp('');
      setShopAltMobile('');
      setShopAddress('');
      setShopCountry('India');
      setShopPinCode('');
      setShopGstNumber('');
      setShopRegDate(new Date().toISOString().slice(0, 10));
      setShopCustomRate('');
      setShopApprovalStatus('Approved');
      setShopRemarks('');
    }
    setShopModalOpen(true);
  };

  const handleSaveShop = async (e: React.FormEvent) => {
    e.preventDefault();
    setShopError(null);
    if (!shopName.trim() || !shopOwner.trim() || shopMobile.trim().length < 10) {
      setShopError('Shop Name, Owner Name, and valid 10-digit Mobile are required.');
      return;
    }
    if (shopPinCode.trim() && !/^\d{6}$/.test(shopPinCode.trim())) {
      setShopError('PIN Code must be 6 digits.');
      return;
    }
    const parsedCustomRate = shopCustomRate.trim() === '' ? null : Number(shopCustomRate);
    if (parsedCustomRate !== null && (!Number.isFinite(parsedCustomRate) || parsedCustomRate < 0)) {
      setShopError('Custom Rate Per Card must be 0 or greater.');
      return;
    }

    setSavingShop(true);
    try {
      let savedShopPayload: WholesaleShop;
      if (editingShop) {
        try {
          const res = await cscApi.updateWholesaleShop(editingShop.id, {
            shopName: shopName.trim(),
            ownerName: shopOwner.trim(),
            mobile: shopMobile.trim(),
            whatsapp: shopWhatsapp.trim() || shopMobile.trim(),
            altMobile: shopAltMobile.trim(),
            address: shopAddress.trim(),
            country: shopCountry.trim() || 'India',
            pinCode: shopPinCode.trim() || undefined,
            gstNumber: shopGstNumber.trim().toUpperCase() || undefined,
            registrationDate: shopRegDate,
            remarks: shopRemarks.trim(),
            ...(isAdmin
              ? {
                  customRatePerCard: parsedCustomRate,
                  approvalStatus: shopApprovalStatus,
                  reason: 'Updated via Wholesale Shop profile modal',
                }
              : {}),
          });
          savedShopPayload = res.data;
        } catch (apiErr) {
          const msg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
          if (!msg.includes('not found') && !msg.includes('404')) throw apiErr;
          savedShopPayload = {
            ...editingShop,
            shopName: shopName.trim(),
            ownerName: shopOwner.trim(),
            mobile: shopMobile.trim(),
            whatsapp: shopWhatsapp.trim() || shopMobile.trim(),
            altMobile: shopAltMobile.trim(),
            address: shopAddress.trim(),
            country: shopCountry.trim() || 'India',
            pinCode: shopPinCode.trim() || undefined,
            gstNumber: shopGstNumber.trim().toUpperCase() || undefined,
            registrationDate: shopRegDate,
            remarks: shopRemarks.trim(),
            customRatePerCard: isAdmin ? parsedCustomRate : editingShop.customRatePerCard,
            approvalStatus: isAdmin ? shopApprovalStatus : editingShop.approvalStatus,
          };
        }
      } else {
        const res = await cscApi.createWholesaleShop({
          shopName: shopName.trim(),
          ownerName: shopOwner.trim(),
          mobile: shopMobile.trim(),
          whatsapp: shopWhatsapp.trim() || shopMobile.trim(),
          altMobile: shopAltMobile.trim(),
          address: shopAddress.trim(),
          country: shopCountry.trim() || 'India',
          pinCode: shopPinCode.trim() || undefined,
          gstNumber: shopGstNumber.trim().toUpperCase() || undefined,
          registrationDate: shopRegDate,
          customRatePerCard: isAdmin ? parsedCustomRate : null,
          approvalStatus: isAdmin ? shopApprovalStatus : 'Approved',
          remarks: shopRemarks.trim(),
        });
        savedShopPayload = res.data;
      }

      const savedShop = await saveWholesaleShopToFirestore(savedShopPayload);
      setCloudShops((prev) => [...prev.filter((s) => s.id !== savedShop.id), savedShop]);
      if (isAdmin && editingShop && editingShop.customRatePerCard !== parsedCustomRate) {
        const histEntry: PvcRateHistoryEntry = {
          id: `PVCRH-${Date.now().toString(36).toUpperCase()}`,
          targetType: 'SHOP_CUSTOM_RATE',
          targetId: savedShop.id,
          label: `${savedShop.shopName} (${savedShop.shopCode})`,
          oldRate: editingShop.customRatePerCard ?? null,
          newRate: parsedCustomRate,
          reason: 'Wholesale Shop Rate Updated',
          adminId: currentUser.userId,
          changedAt: new Date().toISOString(),
        };
        await savePvcRateHistoryToFirestore(histEntry);
        setCloudRateHistory((prev) => [histEntry, ...prev]);
      }

      onShowToast('success', editingShop ? 'Wholesale Shop Updated & Synced' : 'Wholesale Shop Registered & Synced');
      setShopModalOpen(false);
      setEditingShop(null);
      void loadAll();
    } catch (err) {
      const msg = extractFriendlyErrorMessage(err, 'Unable to save wholesale shop.');
      setShopError(msg);
      onShowToast('error', 'Shop Save Error', msg);
    } finally {
      setSavingShop(false);
    }
  };

  const handleSaveAdminShopRate = async (shop: WholesaleShop) => {
    if (!isAdmin) return;
    const draft = shopRateDrafts[shop.id];
    if (!draft) return;
    const nextRate = draft.rate.trim() === '' ? null : Number(draft.rate);
    if (nextRate !== null && (!Number.isFinite(nextRate) || nextRate < 0)) {
      onShowToast('error', 'Invalid Rate', 'Custom Rate must be empty (use Wholesale Slabs) or >= 0.');
      return;
    }
    const reason = draft.reason.trim() || 'Admin wholesale rate/approval update';
    setSavingShopRateId(shop.id);
    try {
      let updatedShop: WholesaleShop;
      try {
        const res = await cscApi.updateWholesaleShop(shop.id, {
          customRatePerCard: nextRate,
          approvalStatus: draft.approvalStatus,
          reason,
        });
        updatedShop = res.data;
      } catch (apiErr) {
        const msg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
        if (!msg.includes('not found') && !msg.includes('404')) throw apiErr;
        updatedShop = {
          ...shop,
          customRatePerCard: nextRate,
          approvalStatus: draft.approvalStatus,
        };
      }
      const saved = await saveWholesaleShopToFirestore(updatedShop);
      const histEntry: PvcRateHistoryEntry = {
        id: `PVCRH-${Date.now().toString(36).toUpperCase()}`,
        targetType: 'SHOP_CUSTOM_RATE',
        targetId: shop.id,
        label: `${shop.shopName} (${shop.shopCode})`,
        oldRate: shop.customRatePerCard ?? null,
        newRate: nextRate,
        reason,
        adminId: currentUser.userId,
        changedAt: new Date().toISOString(),
      };
      await savePvcRateHistoryToFirestore(histEntry);
      setCloudShops((prev) => [...prev.filter((s) => s.id !== saved.id), saved]);
      setCloudRateHistory((prev) => [histEntry, ...prev]);
      setShopRateDrafts((prev) => ({
        ...prev,
        [shop.id]: { ...draft, reason: '' },
      }));
      onShowToast('success', 'Wholesale Shop Rate Updated', `${shop.shopName} saved & logged to Rate History.`);
      void loadAll();
    } catch (err) {
      onShowToast('error', 'Update Blocked', extractFriendlyErrorMessage(err));
    } finally {
      setSavingShopRateId(null);
    }
  };

  const handleInspectShop = async (id: string) => {
    try {
      const res = await cscApi.getWholesaleShopProfile(id);
      const raw = res.data as WholesaleShopProfilePayload & {
        totalOrders?: number;
        totalCardsPrinted?: number;
        totalAmount?: number;
        totalPaid?: number;
        pendingDue?: number;
      };
      setShopProfile(
        raw.metrics
          ? raw
          : {
              shop: raw.shop,
              metrics: {
                totalOrders: raw.totalOrders ?? 0,
                totalCardsPrinted: raw.totalCardsPrinted ?? 0,
                totalBilled: raw.totalAmount ?? 0,
                totalPaid: raw.totalPaid ?? 0,
                pendingDue: raw.pendingDue ?? 0,
              },
              orders: raw.orders || [],
            }
      );
    } catch (err) {
      const shop = shops.find((s) => s.id === id);
      if (shop) {
        const shopOrders = orders.filter((o) => o.shopId === id);
        setShopProfile({
          shop,
          metrics: {
            totalOrders: shopOrders.length,
            totalCardsPrinted: shopOrders.reduce((s, o) => s + o.totalCards, 0),
            totalBilled: shopOrders.reduce((s, o) => s + o.grandTotal, 0),
            totalPaid: shopOrders.reduce((s, o) => s + o.totalPaid, 0),
            pendingDue: shopOrders.reduce((s, o) => s + o.remainingDue, 0),
          },
          orders: shopOrders,
        });
        return;
      }
      onShowToast('error', 'Failed to load Shop Profile', extractFriendlyErrorMessage(err));
    }
  };

  const handleCollectPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payOrder) return;
    setPaymentError(null);
    const amt = Number(payAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      setPaymentError('Enter a valid positive payment amount.');
      return;
    }
    setSavingPayment(true);
    try {
      let updatedOrder: PvcOrder;
      let receiptNo = '';
      try {
        const res = await cscApi.collectPvcPayment(payOrder.orderId, {
          amount: amt,
          paymentMethod: payMethod,
          paymentReference: payRef.trim(),
        });
        updatedOrder = res.data.order;
        receiptNo = res.data.receipt.receiptNumber;
      } catch (apiErr) {
        const apiMsg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
        if (!apiMsg.includes('not found') && !apiMsg.includes('404')) throw apiErr;
        const nowIso = new Date().toISOString();
        receiptNo = `PVCR-${Date.now().toString(36).toUpperCase()}`;
        const nextPaid = payOrder.totalPaid + amt;
        const nextDue = Math.max(0, payOrder.grandTotal - nextPaid);
        updatedOrder = {
          ...payOrder,
          additionalPayments: payOrder.additionalPayments + amt,
          totalPaid: nextPaid,
          remainingDue: nextDue,
          paymentStatus: nextDue <= 0 ? 'Paid' : 'Partial',
          payments: [
            ...(payOrder.payments || []),
            {
              receiptNumber: receiptNo,
              orderId: payOrder.orderId,
              orderType: 'PVC_ORDER',
              customerId: payOrder.shopId || payOrder.customerId || 'WALKIN',
              customerName: payOrder.shopName || payOrder.customerName,
              mobile: payOrder.mobile,
              amount: amt,
              paymentType: 'Due Collection',
              paymentMethod: payMethod,
              paymentReference: payRef.trim(),
              paymentDate: nowIso.slice(0, 10),
              operatorId: currentUser.userId,
              operatorName: currentUser.fullName,
              remarks: '',
              reprintCount: 0,
              createdAt: nowIso,
            },
          ],
          updatedAt: nowIso,
        };
      }

      const savedOrder = await savePvcOrderToFirestore(updatedOrder);
      setCloudOrders((prev) => [savedOrder, ...prev.filter((o) => o.orderId !== savedOrder.orderId)]);
      onShowToast('success', 'Payment Collected & Synced', `Receipt ${receiptNo}`);
      setPayOrder(null);
      void loadAll();
    } catch (err) {
      const msg = extractFriendlyErrorMessage(err, 'Unable to collect payment.');
      setPaymentError(msg);
      onShowToast('error', 'Payment Failed', msg);
    } finally {
      setSavingPayment(false);
    }
  };

  const buildLocalOrderInvoicePayload = (o: PvcOrder): CscReceiptPayload => {
    const shopObj = o.shopId ? shops.find((s) => s.id === o.shopId) : undefined;
    const lastPayment = o.payments?.length ? o.payments[o.payments.length - 1] : null;
    const subtotal = o.subtotalAmount ?? o.items.reduce((s, it) => s + it.lineTotal, 0);
    return {
      receipt: lastPayment || {
        receiptNumber: `INV-${o.orderId}`,
        orderId: o.orderId,
        orderType: 'PVC_ORDER',
        customerId: o.shopId || o.customerId || 'WALKIN',
        customerName: o.shopName || o.customerName,
        mobile: o.mobile,
        amount: 0,
        paymentType: 'Advance',
        paymentMethod: 'Unpaid / Credit Invoice',
        paymentReference: '',
        paymentDate: o.orderDate || new Date().toISOString().slice(0, 10),
        operatorId: o.operatorId || currentUser.userId,
        operatorName: o.operatorName || currentUser.fullName,
        remarks: o.remarks || 'PVC Print Order Invoice',
        reprintCount: 0,
        createdAt: o.createdAt || new Date().toISOString(),
      },
      center: {
        name: companyProfile.companyName || 'MUN COMPUTER',
        address:
          [
            companyProfile.addressLine,
            companyProfile.district,
            companyProfile.stateName,
            companyProfile.countryName,
            companyProfile.pinCode ? `PIN ${companyProfile.pinCode}` : '',
          ]
            .filter(Boolean)
            .join(', ') || 'Authorized CSC & PVC Card Desk, India',
        mobile: companyProfile.mobile || '',
        email: companyProfile.email || '',
        website: companyProfile.website || '',
      },
      orderSummary: {
        orderId: o.orderId,
        customerName: o.shopName ? `${o.shopName} (${o.customerName})` : o.customerName,
        mobile: o.mobile,
        address: o.address || shopObj?.address,
        country: o.country || shopObj?.country || 'India',
        pinCode: o.pinCode || shopObj?.pinCode,
        gstNumber: shopObj?.gstNumber,
        items: o.items.map((it) => ({
          name: it.cardTypeName,
          qty: it.quantity,
          serviceCharge: it.ratePerCard,
          govtFee: 0,
          total: it.lineTotal,
        })),
        subtotalAmount: subtotal,
        discountType: o.discountType,
        discountValue: o.discountValue,
        discountAmount: o.discountAmount ?? 0,
        discountReason: o.discountReason,
        totalAmount: o.grandTotal,
        paidAmount: o.totalPaid,
        remainingDue: o.remainingDue,
      },
    };
  };

  const handleOpenOrderInvoice = async (o: PvcOrder) => {
    try {
      if (o.payments && o.payments.length > 0) {
        const res = await cscApi.reprintReceipt(o.payments[o.payments.length - 1].receiptNumber);
        setReceiptPreview(res.data);
      } else {
        const res = await cscApi.getPvcOrderInvoice(o.orderId);
        setReceiptPreview(res.data);
      }
    } catch {
      setReceiptPreview(buildLocalOrderInvoicePayload(o));
    }
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div>
          <h2 className={`${embedded ? 'text-lg' : 'text-xl'} font-bold tracking-tight text-neutral-950 dark:text-white flex items-center gap-2`}>
            <CreditCard className="h-5 w-5 text-blue-700 dark:text-blue-400 shrink-0" />
            <span>PVC Card Printing Workspace (Individual &amp; Wholesale)</span>
          </h2>
          <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-1">
            {cardTypes.length} Card Types · Individual Slabs: 1 PC ₹80 · 2–4 PC ₹77.50 · 5–6 PC ₹75 · 7–10 PC ₹72.50 · 11–13 PC ₹70 · Wholesale Slabs:{' '}
            {wholesaleSlabs.length === 0 ? 'Custom / Admin-Configured' : `${wholesaleSlabs.length} active`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="inline-flex flex-wrap rounded-md border border-neutral-200 dark:border-neutral-700 overflow-hidden bg-neutral-50 dark:bg-neutral-900">
            {(
              [
                { k: 'orders', label: `Orders (${orders.length})`, Icon: CreditCard },
                { k: 'slabs', label: `Slabs (${slabs.length})`, Icon: Sliders },
                { k: 'wholesale-rates', label: 'Wholesale Control', Icon: History },
                { k: 'shops', label: `Shops (${shops.length})`, Icon: Building2 },
                { k: 'profiles', label: `Ledger (${customerProfiles.length})`, Icon: Users },
                { k: 'reports', label: '8 Reports', Icon: BarChart3 },
                { k: 'cards', label: `Cards (${cardTypes.length})`, Icon: Layers },
              ] as const
            ).map((t) => {
              const IconComp = t.Icon;
              return (
                <button
                  key={t.k}
                  type="button"
                  onClick={() => setTab(t.k)}
                  className={`px-2.5 h-8 text-xs font-medium cursor-pointer whitespace-nowrap inline-flex items-center gap-1.5 border-r last:border-r-0 border-neutral-200 dark:border-neutral-700 ${
                    tab === t.k
                      ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                      : 'text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                  }`}
                >
                  <IconComp className="h-3.5 w-3.5" />
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>
          <Button variant="outline" size="sm" onClick={loadAll} loading={loading} icon={<RefreshCw className="h-3.5 w-3.5" />}>
            Refresh
          </Button>
        </div>
      </div>

      {/* TAB 1: ORDERS DESK */}
      {tab === 'orders' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Order Creation Panel */}
          <form
            onSubmit={handleCreateOrder}
            className="lg:col-span-5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3.5 text-xs"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-neutral-950 dark:text-white flex items-center gap-1.5">
                <CreditCard className="h-4 w-4 text-blue-800 dark:text-blue-400" />
                New PVC Print Order
              </h3>
              <div className="inline-flex rounded border border-neutral-200 dark:border-neutral-700 overflow-hidden">
                {(['INDIVIDUAL', 'WHOLESALE'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setOrderMode(m)}
                    className={`px-2.5 h-7 text-[11px] font-semibold cursor-pointer ${
                      orderMode === m
                        ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                        : 'text-neutral-600 dark:text-neutral-300'
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>

            {orderMode === 'INDIVIDUAL' && (
              <div className="p-2 rounded bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900 text-[11px] text-blue-900 dark:text-blue-200">
                <span className="font-semibold">Individual Automatic Slabs:</span>{' '}
                {individualSlabs.map((s) => `${s.minQty === s.maxQty ? `${s.minQty} PC` : `${s.minQty}–${s.maxQty} PC`} = ${formatINR(s.ratePerCard)}`).join(' · ')}
              </div>
            )}

            {orderMode === 'INDIVIDUAL' ? (
              <div className="space-y-2 relative">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-neutral-700 dark:text-neutral-300">
                    Customer Lookup &amp; Profile Link
                  </span>
                  {matchedCustomerByIdOrMobile ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                      <UserCheck className="h-3 w-3" />
                      Existing Customer Linked ({matchedCustomerByIdOrMobile.customerId})
                      {selectedCustomerId && (
                        <button
                          type="button"
                          onClick={() => setSelectedCustomerId(null)}
                          className="ml-1 underline text-emerald-800 dark:text-emerald-200 cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </span>
                  ) : (custName.trim() || custMobile.replace(/\D/g, '').length >= 4) ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-sky-50 dark:bg-sky-950/50 border border-sky-200 dark:border-sky-800 text-[11px] font-semibold text-sky-700 dark:text-sky-300">
                      New Customer
                    </span>
                  ) : null}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="relative">
                    <label className="block font-medium mb-1">Customer Name *</label>
                    <input
                      type="text"
                      required
                      value={custName}
                      onFocus={() => setLookupField('name')}
                      onBlur={() => window.setTimeout(() => setLookupField((f) => (f === 'name' ? null : f)), 180)}
                      onChange={(e) => {
                        setCustName(e.target.value);
                        setLookupField('name');
                      }}
                      placeholder="Search existing or enter walk-in name"
                      className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div className="relative">
                    <label className="block font-medium mb-1">Mobile (+91) *</label>
                    <MobileNumberInput
                      required
                      value={custMobile}
                      onFocus={() => setLookupField('mobile')}
                      onBlur={() => window.setTimeout(() => setLookupField((f) => (f === 'mobile' ? null : f)), 180)}
                      onChange={(val) => {
                        setCustMobile(val);
                        setLookupField('mobile');
                        if (selectedCustomerId) {
                          const linked = mainCustomers.find((c) => c.customerId === selectedCustomerId);
                          const linkedDigits = String(linked?.mobile || '').replace(/\D/g, '').slice(-10);
                          if (linkedDigits && val.replace(/\D/g, '').slice(-10) !== linkedDigits) {
                            setSelectedCustomerId(null);
                          }
                        }
                      }}
                      aria-label="Customer mobile number"
                    />
                  </div>
                </div>

                {customerLookupMatches.length > 0 && (
                  <div
                    role="listbox"
                    aria-label="Matching existing customers"
                    className="absolute z-30 left-0 right-0 mt-1 max-h-56 overflow-y-auto bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md shadow-lg divide-y divide-neutral-100 dark:divide-neutral-800"
                  >
                    {customerLookupMatches.map((c) => (
                      <button
                        key={c.customerId}
                        type="button"
                        onMouseDown={(evt) => {
                          evt.preventDefault();
                          handleSelectMainCustomer(c);
                        }}
                        className="w-full text-left px-3 py-2 hover:bg-blue-50 dark:hover:bg-blue-950/40 flex items-center justify-between gap-2 cursor-pointer"
                      >
                        <div className="min-w-0">
                          <div className="font-semibold text-neutral-950 dark:text-white truncate">
                            {c.fullName}{' '}
                            <span className="font-mono text-[10px] text-neutral-500">
                              ({c.customerId})
                            </span>
                          </div>
                          <div className="text-[11px] text-neutral-500 truncate">
                            {c.presentAddress || c.village || '—'}
                            {c.pinCode ? ` · PIN ${c.pinCode}` : ''}
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className="font-mono font-semibold text-neutral-800 dark:text-neutral-200">
                            {formatIndianMobile(c.mobile)}
                          </div>
                          <div
                            className={`text-[10px] font-semibold ${
                              c.status === 'Active' ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'
                            }`}
                          >
                            {c.status}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="font-medium">Select Wholesale Shop *</label>
                  <button
                    type="button"
                    onClick={() => openShopModal()}
                    className="text-blue-800 dark:text-blue-400 hover:underline cursor-pointer"
                  >
                    + Register Shop
                  </button>
                </div>
                <select
                  required
                  value={selectedShopId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setSelectedShopId(nextId);
                    const sh = shops.find((x) => x.id === nextId);
                    if (sh) {
                      if (!orderAddress.trim() && sh.address) setOrderAddress(sh.address);
                      if (!orderPinCode.trim() && sh.pinCode) setOrderPinCode(sh.pinCode);
                      setOrderCountry(sh.country || 'India');
                    }
                  }}
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                >
                  <option value="">-- Choose Registered Shop --</option>
                  {shops.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.shopCode} · {s.shopName} ({s.ownerName} · {formatIndianMobile(s.mobile)})
                      {s.customRatePerCard !== null && s.customRatePerCard !== undefined
                        ? ` · Custom ₹${s.customRatePerCard}/card`
                        : ' · Wholesale Slab'}
                      {s.approvalStatus && s.approvalStatus !== 'Approved' ? ` [${s.approvalStatus}]` : ''}
                    </option>
                  ))}
                </select>
                {selectedShop && (
                  <div className="text-[11px] text-neutral-500 flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Rate Mode:{' '}
                      <strong className="text-neutral-900 dark:text-neutral-100">
                        {selectedShop.customRatePerCard !== null && selectedShop.customRatePerCard !== undefined
                          ? `Shop Custom Rate (${formatINR(selectedShop.customRatePerCard)}/card)`
                          : 'Admin Wholesale Slabs'}
                      </strong>
                    </span>
                    <span
                      className={`font-mono font-semibold ${
                        (selectedShop.approvalStatus || 'Approved') === 'Approved'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-amber-700 dark:text-amber-400'
                      }`}
                    >
                      Status: {selectedShop.approvalStatus || 'Approved'}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Multi Card-Type Items */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="font-medium">Card Types &amp; Quantities</label>
                <button
                  type="button"
                  onClick={() =>
                    setDraftLines((prev) => [
                      ...prev,
                      { cardTypeId: cardTypes[0]?.id || 'PVC-01', quantity: 1 },
                    ])
                  }
                  className="text-blue-800 dark:text-blue-400 hover:underline cursor-pointer"
                >
                  + Add Card Line
                </button>
              </div>

              {draftLines.map((line, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <select
                    value={line.cardTypeId}
                    onChange={(e) =>
                      setDraftLines((prev) =>
                        prev.map((p, i) => (i === idx ? { ...p, cardTypeId: e.target.value } : p))
                      )
                    }
                    className="flex-1 h-9 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                  >
                    {cardTypes.filter((c) => c.active).map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min="1"
                    value={line.quantity}
                    onChange={(e) =>
                      setDraftLines((prev) =>
                        prev.map((p, i) =>
                          i === idx ? { ...p, quantity: Math.max(1, Number(e.target.value)) } : p
                        )
                      )
                    }
                    className="w-20 h-9 px-2 font-mono text-right bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                  />
                  {draftLines.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setDraftLines((prev) => prev.filter((_, i) => i !== idx))}
                      className="p-2 text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30 rounded cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              ))}
            </div>

            {/* Configurable Discount Inputs */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label className="font-medium">
                  Discount {maxDiscountPercent < 100 ? `(Max ${maxDiscountPercent}%)` : ''}
                </label>
                <div className="inline-flex rounded border border-neutral-200 dark:border-neutral-700 overflow-hidden">
                  {(['FLAT', 'PERCENT'] as const).map((dt) => (
                    <button
                      key={dt}
                      type="button"
                      onClick={() => setDiscountType(dt)}
                      className={`px-2 py-0.5 text-[11px] font-semibold cursor-pointer ${
                        discountType === dt
                          ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                          : 'text-neutral-600 dark:text-neutral-300'
                      }`}
                    >
                      {dt === 'FLAT' ? '₹ Flat' : '% Percent'}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  max={discountType === 'PERCENT' ? 100 : undefined}
                  value={discountValue}
                  onChange={(e) => setDiscountValue(e.target.value)}
                  placeholder={discountType === 'PERCENT' ? 'Discount %' : 'Discount ₹'}
                  className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                />
                <input
                  type="text"
                  value={discountReason}
                  onChange={(e) => setDiscountReason(e.target.value)}
                  placeholder="Discount Reason / Note (optional)..."
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                />
              </div>
            </div>

            {quoteError ? (
              <div className="p-3 rounded bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200 flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold">Billing / Slab Validation</div>
                  <div className="mt-0.5">{quoteError}</div>
                </div>
              </div>
            ) : (
              quoteItems.length > 0 && (
                <div className="p-3 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 space-y-1.5">
                  {quoteMeta && (
                    <div className="text-[11px] font-medium text-blue-900 dark:text-blue-300 bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900 rounded px-2 py-1 font-mono">
                      {quoteMeta.appliedRateType === 'SHOP_CUSTOM_RATE'
                        ? `Combined quantity: ${quoteMeta.totalCards} cards, Shop Custom Rate, rate ${formatINR(quoteMeta.appliedRatePerCard ?? quoteItems[0]?.ratePerCard ?? 0)}`
                        : `Combined quantity: ${quoteMeta.totalCards} cards, slab ${quoteMeta.appliedSlabRange ?? '—'}, rate ${formatINR(quoteMeta.appliedRatePerCard ?? quoteItems[0]?.ratePerCard ?? 0)}`}
                    </div>
                  )}
                  {quoteItems.map((q, i) => (
                    <div key={i} className="flex justify-between font-mono tabular-nums">
                      <span className="truncate">
                        {q.cardTypeName} ({q.quantity} × {formatINR(q.ratePerCard)})
                      </span>
                      <span className="font-semibold">{formatINR(q.lineTotal)}</span>
                    </div>
                  ))}
                  {quoteDiscount > 0 && (
                    <>
                      <div className="border-t border-neutral-200 dark:border-neutral-800 pt-1 flex justify-between font-mono text-neutral-600 dark:text-neutral-400">
                        <span>Subtotal</span>
                        <span>{formatINR(quoteSubtotal)}</span>
                      </div>
                      <div className="flex justify-between font-mono text-rose-700 dark:text-rose-400">
                        <span>
                          Discount{discountType === 'PERCENT' ? ` (${discountValue}%)` : ''}
                        </span>
                        <span>-{formatINR(quoteDiscount)}</span>
                      </div>
                    </>
                  )}
                  <div className="border-t border-neutral-200 dark:border-neutral-800 pt-1.5 flex justify-between font-bold text-sm">
                    <span>Net Payable Total</span>
                    <span className="font-mono text-emerald-700 dark:text-emerald-400">
                      {formatINR(quoteGrandTotal)}
                    </span>
                  </div>
                  {(Number(advancePayment) || 0) > 0 && (
                    <div className="flex justify-between font-mono text-[11px] text-neutral-600 dark:text-neutral-400">
                      <span>Paid: {formatINR(Math.min(quoteGrandTotal, Math.max(0, Number(advancePayment) || 0)))}</span>
                      <span>Due: {formatINR(Math.max(0, quoteGrandTotal - Math.max(0, Number(advancePayment) || 0)))}</span>
                    </div>
                  )}
                </div>
              )
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block font-medium mb-1">Advance / Paid Now (₹)</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={advancePayment}
                  onChange={(e) => setAdvancePayment(e.target.value)}
                  className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Payment Method</label>
                <select
                  value={paymentMethod}
                  onChange={(e) => setPaymentMethod(e.target.value)}
                  className="w-full h-9 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                >
                  {paymentMethods.map((m) => (
                    <option key={m.id} value={m.name}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                type="text"
                value={orderAddress}
                onChange={(e) => setOrderAddress(e.target.value)}
                placeholder="Address (India)"
                className="sm:col-span-2 h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
              <input
                type="text"
                maxLength={6}
                value={orderPinCode}
                onChange={(e) => setOrderPinCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="PIN (6 digits)"
                className="h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                type="text"
                value={orderCountry}
                onChange={(e) => setOrderCountry(e.target.value)}
                placeholder="Country (India)"
                className="h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
              <input
                type="text"
                value={paymentReference}
                onChange={(e) => setPaymentReference(e.target.value)}
                placeholder="UTR / Reference"
                className="h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
              <input
                type="text"
                value={orderRemarks}
                onChange={(e) => setOrderRemarks(e.target.value)}
                placeholder="Remarks..."
                className="h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>

            <Button type="submit" variant="primary" size="md" loading={submittingOrder} className="w-full" disabled={Boolean(quoteError)}>
              Create PVC Order
            </Button>
          </form>

          {/* PVC Orders List */}
          <div className="lg:col-span-7 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
                  Recent PVC Card Orders ({filteredOrders.length})
                </h3>
                <span className="text-[11px] font-mono text-neutral-500">
                  A4 Invoice / Receipt available on every order
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="search"
                    value={ordersSearch}
                    onChange={(e) => setOrdersSearch(e.target.value)}
                    placeholder="Order ID, name, mobile..."
                    className="h-8 pl-7 pr-2.5 text-xs bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                  />
                </div>
                <select
                  value={ordersFilterMode}
                  onChange={(e) => setOrdersFilterMode(e.target.value as 'ALL' | 'INDIVIDUAL' | 'WHOLESALE')}
                  className="h-8 px-2 text-xs bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                >
                  <option value="ALL">All Modes</option>
                  <option value="INDIVIDUAL">INDIVIDUAL</option>
                  <option value="WHOLESALE">WHOLESALE</option>
                </select>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
                  <tr>
                    <th className="px-3 py-2.5">Order / Party</th>
                    <th className="px-3 py-2.5">Mode &amp; Cards</th>
                    <th className="px-3 py-2.5 text-right">Total</th>
                    <th className="px-3 py-2.5 text-right">Due</th>
                    <th className="px-3 py-2.5">Delivery</th>
                    <th className="px-3 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                  {filteredOrders.map((o) => (
                    <tr key={o.orderId}>
                      <td className="px-3 py-2.5">
                        <div className="font-mono font-semibold text-neutral-950 dark:text-white">
                          {o.orderId}
                        </div>
                        <div className="text-neutral-700 dark:text-neutral-300">
                          {o.shopName ? `${o.shopName} (${o.customerName})` : o.customerName}
                        </div>
                        <div className="text-[11px] font-mono text-neutral-500">
                          {formatIndianMobile(o.mobile)}
                          {o.pinCode ? ` · PIN ${o.pinCode}` : ''}
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="font-mono text-[11px] font-semibold">
                          {o.orderMode}
                          {o.appliedRateType === 'SHOP_CUSTOM_RATE' ? ' · CUSTOM' : ''}
                        </div>
                        <div className="text-neutral-500">
                          {o.totalCards} cards · {o.items.map((it) => it.cardTypeName).join(', ')}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                        <div>{formatINR(o.grandTotal)}</div>
                        {(o.discountAmount ?? 0) > 0 && (
                          <div className="text-[10px] text-rose-600 dark:text-rose-400">
                            Disc -{formatINR(o.discountAmount ?? 0)}
                          </div>
                        )}
                        <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                          Paid {formatINR(o.totalPaid)}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums font-semibold">
                        <span className={o.remainingDue > 0 ? 'text-amber-700 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'}>
                          {formatINR(o.remainingDue)}
                        </span>
                      </td>
                      <td className="px-3 py-2.5">
                        <select
                          value={o.deliveryStatus}
                          onChange={async (e) => {
                            const nextDelivery = e.target.value as PvcOrder['deliveryStatus'];
                            try {
                              let updatedOrder: PvcOrder;
                              try {
                                const res = await cscApi.updatePvcDelivery(o.orderId, nextDelivery);
                                updatedOrder = res.data;
                              } catch (apiErr) {
                                const apiMsg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
                                if (!apiMsg.includes('not found') && !apiMsg.includes('404')) throw apiErr;
                                updatedOrder = {
                                  ...o,
                                  deliveryStatus: nextDelivery,
                                  updatedAt: new Date().toISOString(),
                                };
                              }
                              const savedOrder = await savePvcOrderToFirestore(updatedOrder);
                              setCloudOrders((prev) => [
                                savedOrder,
                                ...prev.filter((item) => item.orderId !== savedOrder.orderId),
                              ]);
                              onShowToast('success', 'Delivery Status Saved', `${savedOrder.orderId} → ${nextDelivery}`);
                              void loadAll();
                            } catch (err) {
                              onShowToast('error', 'Update Failed', extractFriendlyErrorMessage(err));
                            }
                          }}
                          className="h-7 px-1.5 text-[11px] bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                        >
                          {(['Pending', 'Printing', 'Ready for Delivery', 'Delivered', 'Cancelled'] as const).map((st) => (
                            <option key={st} value={st}>
                              {st}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        <div className="inline-flex items-center gap-1">
                          {o.remainingDue > 0 && (
                            <Button
                              variant="primary"
                              size="sm"
                              icon={<Wallet className="h-3 w-3" />}
                              onClick={() => {
                                setPayOrder(o);
                                setPayAmount(String(o.remainingDue));
                              }}
                            >
                              Collect
                            </Button>
                          )}
                          <Button
                            variant="outline"
                            size="sm"
                            icon={<Printer className="h-3 w-3" />}
                            onClick={() => void handleOpenOrderInvoice(o)}
                          >
                            {o.payments.length > 0 ? 'Receipt' : 'A4 Invoice'}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {filteredOrders.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-neutral-500">
                        No matching PVC card printing orders found. Create an order on the left.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: INDIVIDUAL & WHOLESALE SLAB EDITOR */}
      {tab === 'slabs' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <div className="lg:col-span-4 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
                {editingSlabId ? 'Edit PVC Rate Slab' : 'Add PVC Rate Slab (Non-Overlapping)'}
              </h3>
              {editingSlabId && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingSlabId(null);
                    setSlabRate('');
                    setSlabReason('');
                  }}
                  className="text-neutral-500 hover:underline cursor-pointer"
                >
                  Cancel Edit
                </button>
              )}
            </div>
            <p className="text-neutral-500">
              All edits validate non-overlapping ranges and automatically write to PVC Rate History.
            </p>
            {canEditSlabs ? (
              <form onSubmit={handleSaveSlab} className="space-y-3">
                <div>
                  <label className="block font-medium mb-1">Mode</label>
                  <select
                    value={slabMode}
                    onChange={(e) => setSlabMode(e.target.value as 'INDIVIDUAL' | 'WHOLESALE')}
                    className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                  >
                    <option value="INDIVIDUAL">INDIVIDUAL</option>
                    <option value="WHOLESALE">WHOLESALE</option>
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block font-medium mb-1">Min Qty *</label>
                    <input
                      type="number"
                      min="1"
                      required
                      value={slabMin}
                      onChange={(e) => setSlabMin(e.target.value)}
                      className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Max Qty *</label>
                    <input
                      type="number"
                      min="1"
                      required
                      value={slabMax}
                      onChange={(e) => setSlabMax(e.target.value)}
                      className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                </div>
                <div>
                  <label className="block font-medium mb-1">Rate Per Card (INR ₹) *</label>
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    required
                    value={slabRate}
                    onChange={(e) => setSlabRate(e.target.value)}
                    placeholder="e.g. 77.5"
                    className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Change Reason</label>
                  <input
                    type="text"
                    value={slabReason}
                    onChange={(e) => setSlabReason(e.target.value)}
                    placeholder="Audit log note (optional)"
                    className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                  />
                </div>
                <Button type="submit" variant="primary" size="sm" loading={savingSlab} className="w-full" icon={<Plus className="h-3.5 w-3.5" />}>
                  {editingSlabId ? 'Update Rate Slab' : 'Save Rate Slab'}
                </Button>
              </form>
            ) : (
              <div className="p-3 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded text-neutral-500">
                Only ADMIN or Rate-Edit authorized users can modify slabs.
              </div>
            )}
          </div>

          <div className="lg:col-span-8 space-y-4">
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 font-semibold text-xs flex justify-between">
                <span>Individual PVC Rate Slabs (1 PC ₹80 · 2–4 PC ₹77.50 · 5–6 PC ₹75 · 7–10 PC ₹72.50 · 11–13 PC ₹70)</span>
                <span className="font-mono text-neutral-500">{individualSlabs.length} active</span>
              </div>
              <table className="w-full text-left text-xs">
                <thead className="bg-neutral-50 dark:bg-neutral-950 text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                  <tr>
                    <th className="px-4 py-2">Quantity Range</th>
                    <th className="px-4 py-2 text-right">Rate / Card</th>
                    <th className="px-4 py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                  {individualSlabs.map((s) => (
                    <tr key={s.id}>
                      <td className="px-4 py-2 font-mono">{s.minQty} – {s.maxQty} Cards</td>
                      <td className="px-4 py-2 text-right font-mono font-semibold">{formatINR(s.ratePerCard)}</td>
                      <td className="px-4 py-2 text-right">
                        <div className="inline-flex items-center gap-3">
                          {canEditSlabs && (
                            <button
                              type="button"
                              onClick={() => {
                                setEditingSlabId(s.id);
                                setSlabMode(s.mode);
                                setSlabMin(String(s.minQty));
                                setSlabMax(String(s.maxQty));
                                setSlabRate(String(s.ratePerCard));
                              }}
                              className="text-blue-700 dark:text-blue-400 hover:underline cursor-pointer"
                            >
                              Edit
                            </button>
                          )}
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() => handleDeleteSlab(s.id)}
                              className="text-red-600 hover:underline cursor-pointer"
                            >
                              Delete
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 font-semibold text-xs flex justify-between">
                <span>Wholesale PVC Slabs</span>
                <span className="font-mono text-neutral-500">{wholesaleSlabs.length} configured</span>
              </div>
              <table className="w-full text-left text-xs">
                <thead className="bg-neutral-50 dark:bg-neutral-950 text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                  <tr>
                    <th className="px-4 py-2">Quantity Range</th>
                    <th className="px-4 py-2 text-right">Rate / Card</th>
                    <th className="px-4 py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                  {wholesaleSlabs.map((s) => (
                    <tr key={s.id}>
                      <td className="px-4 py-2 font-mono">{s.minQty} – {s.maxQty} Cards</td>
                      <td className="px-4 py-2 text-right font-mono font-semibold">{formatINR(s.ratePerCard)}</td>
                      <td className="px-4 py-2 text-right">
                        <div className="inline-flex items-center gap-3">
                          {canEditSlabs && (
                            <button
                              type="button"
                              onClick={() => {
                                setEditingSlabId(s.id);
                                setSlabMode(s.mode);
                                setSlabMin(String(s.minQty));
                                setSlabMax(String(s.maxQty));
                                setSlabRate(String(s.ratePerCard));
                              }}
                              className="text-blue-700 dark:text-blue-400 hover:underline cursor-pointer"
                            >
                              Edit
                            </button>
                          )}
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() => handleDeleteSlab(s.id)}
                              className="text-red-600 hover:underline cursor-pointer"
                            >
                              Delete
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                  {wholesaleSlabs.length === 0 && (
                    <tr>
                      <td colSpan={3} className="px-4 py-6 text-center text-amber-700 dark:text-amber-400">
                        No Wholesale PVC Slabs configured yet. Use the form on the left to add non-overlapping Wholesale slabs.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: ADMIN WHOLESALE RATE CONTROL & RATE HISTORY */}
      {tab === 'wholesale-rates' && (
        <div className="space-y-5">
          {!isAdmin && (
            <div className="px-4 py-2.5 bg-neutral-50 dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-md flex items-center gap-2 text-xs text-neutral-600 dark:text-neutral-300">
              <Lock className="h-4 w-4 text-amber-600 shrink-0" />
              <span>
                Admin-Only Rate Control: Only ADMIN can modify wholesale partner custom rates, shop approval statuses, or wholesale rate overrides. Rate history remains viewable below for audit transparency.
              </span>
            </div>
          )}

          {/* Per-Shop Custom Rate & Approval Control */}
          <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold flex items-center gap-2">
                  <IndianRupee className="h-4 w-4 text-blue-700 dark:text-blue-400" />
                  Wholesale Partner Rate &amp; Approval Control
                </h3>
                <p className="text-[11px] text-neutral-500 mt-0.5">
                  Leave Custom Rate blank to automatically apply Wholesale Rate Slabs. All changes are recorded permanently in the audit log below.
                </p>
              </div>
              <Button size="sm" variant="outline" onClick={() => setTab('slabs')}>
                Edit Wholesale Slabs ({wholesaleSlabs.length})
              </Button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
                  <tr>
                    <th className="px-4 py-2.5">Shop</th>
                    <th className="px-4 py-2.5">Approval Status</th>
                    <th className="px-4 py-2.5">Custom Rate / Card (₹)</th>
                    <th className="px-4 py-2.5">Audit Reason</th>
                    <th className="px-4 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                  {shops.map((sh) => {
                    const draft = shopRateDrafts[sh.id] || {
                      rate: sh.customRatePerCard !== null && sh.customRatePerCard !== undefined ? String(sh.customRatePerCard) : '',
                      approvalStatus: sh.approvalStatus || 'Approved',
                      reason: '',
                    };
                    return (
                      <tr key={sh.id}>
                        <td className="px-4 py-2.5">
                          <div className="font-mono text-[11px] text-neutral-500">{sh.shopCode}</div>
                          <div className="font-semibold text-neutral-950 dark:text-white">{sh.shopName}</div>
                          <div className="text-[11px] text-neutral-500">{sh.ownerName} · {formatIndianMobile(sh.mobile)}</div>
                        </td>
                        <td className="px-4 py-2.5">
                          <select
                            disabled={!isAdmin}
                            value={draft.approvalStatus}
                            onChange={(e) =>
                              setShopRateDrafts((prev) => ({
                                ...prev,
                                [sh.id]: {
                                  ...draft,
                                  approvalStatus: e.target.value as NonNullable<WholesaleShop['approvalStatus']>,
                                },
                              }))
                            }
                            className="h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded disabled:opacity-60"
                          >
                            <option value="Approved">Approved</option>
                            <option value="Pending">Pending</option>
                            <option value="Suspended">Suspended</option>
                          </select>
                        </td>
                        <td className="px-4 py-2.5">
                          <input
                            type="number"
                            min="0"
                            step="0.5"
                            disabled={!isAdmin}
                            value={draft.rate}
                            onChange={(e) =>
                              setShopRateDrafts((prev) => ({
                                ...prev,
                                [sh.id]: { ...draft, rate: e.target.value },
                              }))
                            }
                            placeholder="Use Slabs"
                            className="w-28 h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded disabled:opacity-60"
                          />
                        </td>
                        <td className="px-4 py-2.5">
                          <input
                            type="text"
                            disabled={!isAdmin}
                            value={draft.reason}
                            onChange={(e) =>
                              setShopRateDrafts((prev) => ({
                                ...prev,
                                [sh.id]: { ...draft, reason: e.target.value },
                              }))
                            }
                            placeholder="Reason for change..."
                            className="w-full min-w-[160px] h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded disabled:opacity-60"
                          />
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          {isAdmin ? (
                            <Button
                              size="sm"
                              variant="primary"
                              loading={savingShopRateId === sh.id}
                              onClick={() => void handleSaveAdminShopRate(sh)}
                            >
                              Save Rate
                            </Button>
                          ) : (
                            <span className="text-neutral-400">View Only</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {shops.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-neutral-500">
                        No wholesale partner shops registered yet. Register a shop from the Wholesale Shops tab.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* PVC Rate History Audit Log */}
          <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 flex items-center justify-between">
              <h3 className="text-sm font-semibold flex items-center gap-2">
                <History className="h-4 w-4" />
                PVC Rate Change Audit History ({rateHistory.length})
              </h3>
              <span className="text-[11px] text-neutral-500">
                Tracks all Individual Slab, Wholesale Slab &amp; Shop Custom Rate updates
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
                  <tr>
                    <th className="px-4 py-2.5">Date / Time</th>
                    <th className="px-4 py-2.5">Type &amp; Target</th>
                    <th className="px-4 py-2.5 text-right">Previous Rate</th>
                    <th className="px-4 py-2.5 text-right">New Rate</th>
                    <th className="px-4 py-2.5">Reason</th>
                    <th className="px-4 py-2.5">Admin ID</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                  {rateHistory.map((h) => (
                    <tr key={h.id}>
                      <td className="px-4 py-2.5 font-mono text-neutral-500 whitespace-nowrap">
                        {formatDateTimeIST(h.changedAt)}
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="font-mono text-[10px] text-neutral-500">{h.targetType}</div>
                        <div className="font-medium text-neutral-950 dark:text-white">{h.label}</div>
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-neutral-500">
                        {h.oldRate !== null && h.oldRate !== undefined ? formatINR(h.oldRate) : 'Slab / Blank'}
                        {h.oldRange ? ` (${h.oldRange})` : ''}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono font-semibold text-emerald-700 dark:text-emerald-400">
                        {h.newRate !== null && h.newRate !== undefined ? formatINR(h.newRate) : 'Use Slabs'}
                        {h.newRange ? ` (${h.newRange})` : ''}
                      </td>
                      <td className="px-4 py-2.5 text-neutral-600 dark:text-neutral-300">{h.reason}</td>
                      <td className="px-4 py-2.5 font-mono">{h.adminId}</td>
                    </tr>
                  ))}
                  {rateHistory.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-neutral-500">
                        No PVC rate updates logged yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: WHOLESALE SHOPS */}
      {tab === 'shops' && (
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 flex items-center justify-between">
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <Building2 className="h-4 w-4" /> Registered Wholesale Partner Shops ({shops.length})
            </h3>
            <Button
              type="button"
              variant="primary"
              size="sm"
              icon={<Plus className="h-3.5 w-3.5" />}
              onClick={() => openShopModal()}
            >
              Add Wholesale Shop
            </Button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
                <tr>
                  <th className="px-4 py-2.5">Code / Shop</th>
                  <th className="px-4 py-2.5">Owner &amp; Contacts</th>
                  <th className="px-4 py-2.5">Address / PIN / GST</th>
                  <th className="px-4 py-2.5">Rate &amp; Approval</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                {shops.map((sh) => (
                  <tr key={sh.id}>
                    <td className="px-4 py-2.5">
                      <div className="font-mono text-[11px] text-neutral-500">
                        {sh.shopCode} · Reg {sh.registrationDate || '—'}
                      </div>
                      <div className="font-semibold text-neutral-950 dark:text-white">{sh.shopName}</div>
                    </td>
                    <td className="px-4 py-2.5">
                      <div>{sh.ownerName}</div>
                      <div className="font-mono text-[11px] text-neutral-500">
                        M: {formatIndianMobile(sh.mobile)}
                        {sh.whatsapp ? ` · WA: ${formatIndianMobile(sh.whatsapp)}` : ''}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-neutral-600 dark:text-neutral-300">
                      <div>
                        {sh.address}
                        {sh.country ? `, ${sh.country}` : ', India'}
                      </div>
                      <div className="font-mono text-[11px] text-neutral-500">
                        {sh.pinCode ? `PIN: ${sh.pinCode}` : 'No PIN'}
                        {sh.gstNumber ? ` · GST: ${sh.gstNumber}` : ''}
                      </div>
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="font-mono font-semibold">
                        {sh.customRatePerCard !== null && sh.customRatePerCard !== undefined
                          ? `${formatINR(sh.customRatePerCard)} / card`
                          : 'Wholesale Slab'}
                      </div>
                      <div
                        className={`text-[11px] font-mono ${
                          (sh.approvalStatus || 'Approved') === 'Approved'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-amber-700 dark:text-amber-400'
                        }`}
                      >
                        {sh.approvalStatus || 'Approved'}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <Button variant="outline" size="sm" icon={<Edit3 className="h-3 w-3" />} onClick={() => openShopModal(sh)}>
                          Edit
                        </Button>
                        <Button variant="outline" size="sm" onClick={() => handleInspectShop(sh.id)}>
                          Ledger Profile
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
                {shops.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-neutral-500">
                      No wholesale shops registered yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 5: INDIVIDUAL & WHOLESALE CUSTOMER PROFILES / LEDGER */}
      {tab === 'profiles' && (
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold flex items-center gap-2">
                <Users className="h-4 w-4" />
                Individual &amp; Wholesale Customer Ledger ({filteredProfiles.length})
              </h3>
              <p className="text-[11px] text-neutral-500 mt-0.5">
                Unified billing, printed card volume &amp; pending due directory across all PVC customers and wholesale shops
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={profileSearch}
                  onChange={(e) => setProfileSearch(e.target.value)}
                  placeholder="Name, shop code, mobile, PIN..."
                  className="h-8 pl-7 pr-2.5 text-xs bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                />
              </div>
              <select
                value={profileModeFilter}
                onChange={(e) => setProfileModeFilter(e.target.value as 'ALL' | 'INDIVIDUAL' | 'WHOLESALE')}
                className="h-8 px-2 text-xs bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              >
                <option value="ALL">All Types</option>
                <option value="INDIVIDUAL">Individual Customers</option>
                <option value="WHOLESALE">Wholesale Shops</option>
              </select>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
                <tr>
                  <th className="px-4 py-2.5">Customer / Shop</th>
                  <th className="px-4 py-2.5">Mode &amp; Region</th>
                  <th className="px-4 py-2.5 text-right">Orders / Cards</th>
                  <th className="px-4 py-2.5 text-right">Billed</th>
                  <th className="px-4 py-2.5 text-right">Paid</th>
                  <th className="px-4 py-2.5 text-right">Pending Due</th>
                  <th className="px-4 py-2.5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                {filteredProfiles.map((prof) => (
                  <tr key={prof.profileKey}>
                    <td className="px-4 py-2.5">
                      <div className="font-semibold text-neutral-950 dark:text-white">{prof.displayName}</div>
                      <div className="font-mono text-[11px] text-neutral-500">
                        {prof.shopCode ? `${prof.shopCode} · ` : ''}
                        {formatIndianMobile(prof.mobile)}
                      </div>
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="font-mono text-[11px] font-semibold">{prof.orderMode}</div>
                      <div className="text-[11px] text-neutral-500">
                        {prof.country || 'India'}
                        {prof.pinCode ? ` · PIN ${prof.pinCode}` : ''}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                      {prof.totalOrders} ord · {prof.totalCards} cards
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatINR(prof.totalBilled)}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                      {formatINR(prof.totalPaid)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                      <span className={prof.pendingDue > 0 ? 'text-amber-700 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'}>
                        {formatINR(prof.pendingDue)}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <Button variant="outline" size="sm" onClick={() => setSelectedCustomerProfile(prof)}>
                        View Ledger
                      </Button>
                    </td>
                  </tr>
                ))}
                {filteredProfiles.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-neutral-500">
                      No PVC customer or wholesale profiles match your filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 6: ALL 8 PVC REPORTS */}
      {tab === 'reports' && (
        <div className="space-y-4">
          {/* Report Selector Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
            {PVC_REPORT_DEFINITIONS.map((def) => {
              const active = activeReportKey === def.key;
              return (
                <button
                  key={def.key}
                  type="button"
                  onClick={() => setActiveReportKey(def.key)}
                  className={`p-3 rounded-lg border text-left transition-colors cursor-pointer ${
                    active
                      ? 'bg-neutral-950 text-white border-neutral-950 dark:bg-white dark:text-neutral-950 dark:border-white'
                      : 'bg-white dark:bg-neutral-900 border-neutral-200 dark:border-neutral-800 hover:border-neutral-400'
                  }`}
                >
                  <div className="font-semibold">{def.label}</div>
                  <div className={`text-[11px] mt-0.5 ${active ? 'opacity-80' : 'text-neutral-500'}`}>
                    {def.desc}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Report Filters & Actions */}
          <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <div>
                <label className="block text-[10px] text-neutral-500 mb-0.5">From Date</label>
                <input
                  type="date"
                  value={reportFromDate}
                  onChange={(e) => setReportFromDate(e.target.value)}
                  className="h-8 px-2 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                />
              </div>
              <div>
                <label className="block text-[10px] text-neutral-500 mb-0.5">To Date</label>
                <input
                  type="date"
                  value={reportToDate}
                  onChange={(e) => setReportToDate(e.target.value)}
                  className="h-8 px-2 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                />
              </div>
              <div>
                <label className="block text-[10px] text-neutral-500 mb-0.5">Mode Filter</label>
                <select
                  value={reportModeFilter}
                  onChange={(e) => setReportModeFilter(e.target.value as 'ALL' | 'INDIVIDUAL' | 'WHOLESALE')}
                  className="h-8 px-2 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                >
                  <option value="ALL">ALL</option>
                  <option value="INDIVIDUAL">INDIVIDUAL</option>
                  <option value="WHOLESALE">WHOLESALE</option>
                </select>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                loading={loadingReport}
                onClick={() => void runPvcReport()}
                icon={<RefreshCw className="h-3.5 w-3.5" />}
              >
                Refresh Report
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={handleExportReportCsv}
                disabled={!reportData}
                icon={<Download className="h-3.5 w-3.5" />}
              >
                Export CSV
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => window.print()}
                icon={<Printer className="h-3.5 w-3.5" />}
              >
                Print Report
              </Button>
            </div>
          </div>

          {reportData && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
                <div className="p-3 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg">
                  <div className="text-neutral-500">Orders</div>
                  <div className="text-lg font-bold font-mono">{reportData.summary.totalOrders}</div>
                </div>
                <div className="p-3 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg">
                  <div className="text-neutral-500">Total Cards</div>
                  <div className="text-lg font-bold font-mono">{reportData.summary.totalCards}</div>
                </div>
                <div className="p-3 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg">
                  <div className="text-neutral-500">Revenue Billed</div>
                  <div className="text-lg font-bold font-mono">{formatINR(reportData.summary.totalRevenue)}</div>
                </div>
                <div className="p-3 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg">
                  <div className="text-neutral-500">Collected</div>
                  <div className="text-lg font-bold font-mono text-emerald-700 dark:text-emerald-400">
                    {formatINR(reportData.summary.totalCollected)}
                  </div>
                </div>
                <div className="p-3 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg">
                  <div className="text-neutral-500">Pending Due</div>
                  <div className="text-lg font-bold font-mono text-amber-700 dark:text-amber-400">
                    {formatINR(reportData.summary.totalDue)}
                  </div>
                </div>
                <div className="p-3 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg">
                  <div className="text-neutral-500">Discounts Given</div>
                  <div className="text-lg font-bold font-mono text-rose-700 dark:text-rose-400">
                    {formatINR(reportData.summary.totalDiscount)}
                  </div>
                </div>
              </div>

              <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 flex items-center justify-between text-xs">
                  <span className="font-semibold text-neutral-950 dark:text-white">{reportData.title}</span>
                  <span className="font-mono text-neutral-500">
                    Generated: {formatDateTimeIST(reportData.generatedAt)} · {reportData.rows.length} rows
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
                      <tr>
                        {reportData.columns.map((col, idx) => (
                          <th key={idx} className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                      {reportData.rows.map((row, rIdx) => (
                        <tr key={rIdx}>
                          {row.map((cell, cIdx) => (
                            <td key={cIdx} className="px-3.5 py-2 font-mono tabular-nums whitespace-nowrap">
                              {String(cell ?? '—')}
                            </td>
                          ))}
                        </tr>
                      ))}
                      {reportData.rows.length === 0 && (
                        <tr>
                          <td colSpan={reportData.columns.length} className="px-4 py-8 text-center text-neutral-500">
                            No rows matched for this report &amp; date range.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 7: CARD TYPES */}
      {tab === 'cards' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {isAdmin && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  await cscApi.createPvcCardType({ name: newCardName, description: newCardDesc });
                  onShowToast('success', 'Card Type Added');
                  setNewCardName('');
                  setNewCardDesc('');
                  await loadAll();
                } catch (err) {
                  onShowToast('error', 'Failed', err instanceof Error ? err.message : undefined);
                }
              }}
              className="lg:col-span-4 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3 text-xs"
            >
              <h3 className="text-sm font-semibold">Add Custom PVC Card Type</h3>
              <input
                type="text"
                required
                value={newCardName}
                onChange={(e) => setNewCardName(e.target.value)}
                placeholder="Card type name..."
                className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
              <input
                type="text"
                value={newCardDesc}
                onChange={(e) => setNewCardDesc(e.target.value)}
                placeholder="Description..."
                className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
              <Button type="submit" variant="primary" size="sm" className="w-full">
                Add Card Type
              </Button>
            </form>
          )}
          <div className={`${isAdmin ? 'lg:col-span-8' : 'lg:col-span-12'} bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden`}>
            <table className="w-full text-left text-xs">
              <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
                <tr>
                  <th className="px-4 py-2.5">Code</th>
                  <th className="px-4 py-2.5">Card Name</th>
                  <th className="px-4 py-2.5">Description</th>
                  <th className="px-4 py-2.5 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                {cardTypes.map((ct) => (
                  <tr key={ct.id}>
                    <td className="px-4 py-2.5 font-mono text-neutral-500">{ct.code}</td>
                    <td className="px-4 py-2.5 font-medium text-neutral-950 dark:text-white">{ct.name}</td>
                    <td className="px-4 py-2.5 text-neutral-500">{ct.description}</td>
                    <td className="px-4 py-2.5 text-right font-mono">{ct.active ? 'ACTIVE' : 'INACTIVE'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Register / Edit Shop Modal */}
      <Modal
        isOpen={shopModalOpen}
        onClose={() => {
          setShopError(null);
          setEditingShop(null);
          setShopModalOpen(false);
        }}
        title={editingShop ? `Edit Wholesale Shop — ${editingShop.shopCode}` : 'Register Wholesale Shop'}
      >
        <form onSubmit={handleSaveShop} className="space-y-3 text-xs" noValidate>
          {shopError && (
            <div role="alert" className="px-3 py-2 rounded border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300">
              {shopError}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium mb-1">Shop Name *</label>
              <input
                type="text"
                required
                value={shopName}
                onChange={(e) => setShopName(e.target.value)}
                placeholder="Shop Name *"
                className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Owner Name *</label>
              <input
                type="text"
                required
                value={shopOwner}
                onChange={(e) => setShopOwner(e.target.value)}
                placeholder="Owner Name *"
                className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Shop Mobile (+91) *</label>
              <MobileNumberInput
                required
                value={shopMobile}
                onChange={setShopMobile}
                aria-label="Wholesale shop mobile number"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">WhatsApp (+91)</label>
              <MobileNumberInput
                value={shopWhatsapp}
                onChange={setShopWhatsapp}
                aria-label="Wholesale shop WhatsApp number"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Alternate Mobile (Optional)</label>
              <MobileNumberInput
                value={shopAltMobile}
                onChange={setShopAltMobile}
                aria-label="Wholesale shop alternate mobile number"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Registration Date</label>
              <input
                type="date"
                value={shopRegDate}
                onChange={(e) => setShopRegDate(e.target.value)}
                className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>
          </div>

          <div>
            <label className="block font-medium mb-1">Full Shop Address *</label>
            <input
              type="text"
              required
              value={shopAddress}
              onChange={(e) => setShopAddress(e.target.value)}
              placeholder="Village / Street / District"
              className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block font-medium mb-1">Country</label>
              <input
                type="text"
                value={shopCountry}
                onChange={(e) => setShopCountry(e.target.value)}
                placeholder="India"
                className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">PIN Code (6 digits)</label>
              <input
                type="text"
                maxLength={6}
                value={shopPinCode}
                onChange={(e) => setShopPinCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="e.g. 742101"
                className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">GSTIN (Optional)</label>
              <input
                type="text"
                maxLength={15}
                value={shopGstNumber}
                onChange={(e) => setShopGstNumber(e.target.value.toUpperCase())}
                placeholder="15-char GSTIN"
                className="w-full h-9 px-2.5 font-mono uppercase bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>
          </div>

          {isAdmin && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-2.5 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800">
              <div>
                <label className="block font-medium mb-1">Custom Rate / Card (₹) — Admin</label>
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  value={shopCustomRate}
                  onChange={(e) => setShopCustomRate(e.target.value)}
                  placeholder="Blank = Use Wholesale Slabs"
                  className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Approval Status — Admin</label>
                <select
                  value={shopApprovalStatus}
                  onChange={(e) => setShopApprovalStatus(e.target.value as 'Approved' | 'Pending' | 'Suspended')}
                  className="w-full h-9 px-2 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded"
                >
                  <option value="Approved">Approved</option>
                  <option value="Pending">Pending</option>
                  <option value="Suspended">Suspended</option>
                </select>
              </div>
            </div>
          )}

          <input
            type="text"
            value={shopRemarks}
            onChange={(e) => setShopRemarks(e.target.value)}
            placeholder="Remarks (optional)"
            className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
          />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setShopError(null);
                setEditingShop(null);
                setShopModalOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={savingShop}>
              {editingShop ? 'Save Changes' : 'Register Shop'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Shop Profile Modal */}
      <Modal
        isOpen={Boolean(shopProfile)}
        onClose={() => setShopProfile(null)}
        title={`Shop Profile — ${shopProfile?.shop.shopName || ''}`}
      >
        {shopProfile && (
          <div className="space-y-4 text-xs">
            <div className="p-2.5 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 flex flex-wrap justify-between gap-2">
              <div>
                <div className="font-semibold">
                  {shopProfile.shop.shopCode} · {shopProfile.shop.ownerName}
                </div>
                <div className="text-neutral-500">
                  {shopProfile.shop.address}, {shopProfile.shop.country || 'India'}
                  {shopProfile.shop.pinCode ? ` - ${shopProfile.shop.pinCode}` : ''}
                  {shopProfile.shop.gstNumber ? ` · GST: ${shopProfile.shop.gstNumber}` : ''}
                </div>
              </div>
              <div className="font-mono text-right">
                <div>{formatIndianMobile(shopProfile.shop.mobile)}</div>
                <div className="text-[11px] text-neutral-500">
                  {shopProfile.shop.customRatePerCard !== null && shopProfile.shop.customRatePerCard !== undefined
                    ? `Custom Rate: ${formatINR(shopProfile.shop.customRatePerCard)}`
                    : 'Wholesale Slabs'}
                </div>
              </div>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800">
                <div className="text-neutral-500">Orders</div>
                <div className="text-base font-bold font-mono">{shopProfile.metrics.totalOrders}</div>
              </div>
              <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800">
                <div className="text-neutral-500">Cards Printed</div>
                <div className="text-base font-bold font-mono">{shopProfile.metrics.totalCardsPrinted}</div>
              </div>
              <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800">
                <div className="text-neutral-500">Total Billed</div>
                <div className="text-base font-bold font-mono">{formatINR(shopProfile.metrics.totalBilled)}</div>
              </div>
              <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800">
                <div className="text-neutral-500">Total Paid</div>
                <div className="text-base font-bold font-mono text-emerald-700">{formatINR(shopProfile.metrics.totalPaid)}</div>
              </div>
              <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800">
                <div className="text-neutral-500">Pending Due</div>
                <div className="text-base font-bold font-mono text-amber-700">{formatINR(shopProfile.metrics.pendingDue)}</div>
              </div>
            </div>
            <div className="max-h-60 overflow-y-auto border border-neutral-200 dark:border-neutral-800 rounded">
              <table className="w-full text-left text-xs">
                <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800">
                  <tr>
                    <th className="px-3 py-2">Order</th>
                    <th className="px-3 py-2">Date</th>
                    <th className="px-3 py-2 text-right">Cards</th>
                    <th className="px-3 py-2 text-right">Total</th>
                    <th className="px-3 py-2 text-right">Due</th>
                    <th className="px-3 py-2 text-right">Invoice</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                  {shopProfile.orders.map((o) => (
                    <tr key={o.orderId}>
                      <td className="px-3 py-2 font-mono">{o.orderId}</td>
                      <td className="px-3 py-2 font-mono">{formatDateIST(o.orderDate)}</td>
                      <td className="px-3 py-2 text-right font-mono">{o.totalCards}</td>
                      <td className="px-3 py-2 text-right font-mono">{formatINR(o.grandTotal)}</td>
                      <td className="px-3 py-2 text-right font-mono">{formatINR(o.remainingDue)}</td>
                      <td className="px-3 py-2 text-right">
                        <Button size="sm" variant="outline" onClick={() => void handleOpenOrderInvoice(o)}>
                          A4 Invoice
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Modal>

      {/* Customer / Party Ledger Drilldown Modal */}
      <Modal
        isOpen={Boolean(selectedCustomerProfile)}
        onClose={() => setSelectedCustomerProfile(null)}
        title={`PVC Ledger — ${selectedCustomerProfile?.displayName || ''}`}
      >
        {selectedCustomerProfile && (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800">
                <div className="text-neutral-500">Mode</div>
                <div className="font-bold font-mono">{selectedCustomerProfile.orderMode}</div>
              </div>
              <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800">
                <div className="text-neutral-500">Total Billed</div>
                <div className="font-bold font-mono">{formatINR(selectedCustomerProfile.totalBilled)}</div>
              </div>
              <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800">
                <div className="text-neutral-500">Paid</div>
                <div className="font-bold font-mono text-emerald-700">{formatINR(selectedCustomerProfile.totalPaid)}</div>
              </div>
              <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800">
                <div className="text-neutral-500">Pending Due</div>
                <div className="font-bold font-mono text-amber-700">{formatINR(selectedCustomerProfile.pendingDue)}</div>
              </div>
            </div>

            <div className="max-h-72 overflow-y-auto border border-neutral-200 dark:border-neutral-800 rounded">
              <table className="w-full text-left text-xs">
                <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800">
                  <tr>
                    <th className="px-3 py-2">Order</th>
                    <th className="px-3 py-2">Date</th>
                    <th className="px-3 py-2 text-right">Cards</th>
                    <th className="px-3 py-2 text-right">Total</th>
                    <th className="px-3 py-2 text-right">Due</th>
                    <th className="px-3 py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                  {selectedCustomerProfile.orders.map((o) => (
                    <tr key={o.orderId}>
                      <td className="px-3 py-2 font-mono">{o.orderId}</td>
                      <td className="px-3 py-2 font-mono">{formatDateIST(o.orderDate)}</td>
                      <td className="px-3 py-2 text-right font-mono">{o.totalCards}</td>
                      <td className="px-3 py-2 text-right font-mono">{formatINR(o.grandTotal)}</td>
                      <td className="px-3 py-2 text-right font-mono">{formatINR(o.remainingDue)}</td>
                      <td className="px-3 py-2 text-right">
                        <div className="inline-flex gap-1">
                          {o.remainingDue > 0 && (
                            <Button
                              size="sm"
                              variant="primary"
                              onClick={() => {
                                setSelectedCustomerProfile(null);
                                setPayOrder(o);
                                setPayAmount(String(o.remainingDue));
                              }}
                            >
                              Collect
                            </Button>
                          )}
                          <Button size="sm" variant="outline" onClick={() => void handleOpenOrderInvoice(o)}>
                            A4 Invoice
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Modal>

      {/* Collect PVC Payment Modal */}
      <Modal
        isOpen={Boolean(payOrder)}
        onClose={() => {
          setPaymentError(null);
          setPayOrder(null);
        }}
        title={`Collect Due — ${payOrder?.orderId || ''}`}
      >
        <form onSubmit={handleCollectPayment} className="space-y-3 text-xs" noValidate>
          {paymentError && (
            <div role="alert" className="px-3 py-2 rounded border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300">
              {paymentError}
            </div>
          )}
          <div>
            Remaining Due: <strong className="font-mono">{formatINR(payOrder?.remainingDue ?? 0)}</strong>
          </div>
          <input
            type="number"
            min="1"
            step="0.01"
            required
            value={payAmount}
            onChange={(e) => setPayAmount(e.target.value)}
            className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
          />
          <select
            value={payMethod}
            onChange={(e) => setPayMethod(e.target.value)}
            className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
          >
            {paymentMethods.map((m) => (
              <option key={m.id} value={m.name}>
                {m.name}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={payRef}
            onChange={(e) => setPayRef(e.target.value)}
            placeholder="Payment reference (optional)"
            className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
          />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setPaymentError(null);
                setPayOrder(null);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={savingPayment}>
              Record Payment
            </Button>
          </div>
        </form>
      </Modal>

      <CscReceiptPrintModal
        isOpen={Boolean(receiptPreview)}
        receiptPayload={receiptPreview}
        onClose={() => setReceiptPreview(null)}
      />
    </div>
  );
};
