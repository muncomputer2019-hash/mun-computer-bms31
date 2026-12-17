import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  FileText,
  Plus,
  Printer,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  Wallet,
} from 'lucide-react';
import {
  ALL_CSC_APPLICATION_STATUSES,
  CscApplicationStatus,
  CscDocumentRecord,
  CscOrderItemSnapshot,
  CscOrderRecord,
  CscPaymentEntry,
  CscService,
} from '../../../shared/cscTypes';
import { calculateDiscountedBilling, DiscountType } from '../../../shared/billingDiscount';
import { dedupeServicesByNormalizedName } from '../../../shared/serviceDedupe';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { MobileNumberInput } from '../../components/MobileNumberInput';
import { StatusText } from '../../components/StatusText';
import { UserProfile } from '../../modules/types';
import { CscPaymentMethodItem, CscReceiptPayload, cscApi } from '../../services/cscApi';
import {
  saveCscDocumentToFirestore,
  saveCscOrderToFirestore,
  subscribeCscDocumentsFromFirestore,
  subscribeCscOrdersFromFirestore,
  subscribeCscOverridesFromFirestore,
} from '../../services/cscFirestore';
import {
  downloadCloudAttachment,
  uploadAttachmentToFirebaseStorage,
} from '../../services/storageService';
import { useCloudSync } from '../../services/cloudSync';
import { useCompanyBranding } from '../../services/companyBranding';
import { formatDateIST, formatDateTimeIST, formatINR } from '../../services/formatters';
import { CscReceiptPrintModal } from './CscReceiptPrintModal';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import { useServicesStore } from '../../services/servicesStore';
import { API_SYNC_TOPICS, emitApiSyncTopic } from '../../services/realtimeApiSync';
import {
  BlockAreaType,
  getBlockMunicipalityDropdownOptions,
  useBlockMunicipalityMaster,
} from '../../services/blockMunicipalityApi';
import { clearFormDraft, loadFormDraft, saveFormDraft } from '../../utils/formDraftStorage';

interface CscOrdersPageProps {
  currentUser: UserProfile;
  initialServiceId?: string | null;
  onConsumeInitialService?: () => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

export const CscOrdersPage: React.FC<CscOrdersPageProps> = ({
  currentUser,
  initialServiceId,
  onConsumeInitialService,
  onShowToast,
}) => {
  const cloudSync = useCloudSync();
  const { maxDiscountPercent } = useCompanyBranding();
  const { refreshStats: refreshUnifiedStats } = useServicesStore();
  const [baseServices, setBaseServices] = useState<CscService[]>([]);
  const [cloudServiceOverrides, setCloudServiceOverrides] = useState<CscService[]>([]);
  const [baseOrders, setBaseOrders] = useState<CscOrderRecord[]>([]);
  const [cloudOrders, setCloudOrders] = useState<CscOrderRecord[]>([]);
  const [documents, setDocuments] = useState<CscDocumentRecord[]>([]);
  const [paymentMethods, setPaymentMethods] = useState<CscPaymentMethodItem[]>([]);
  const [loading, setLoading] = useState(true);

  const services = useMemo(() => {
    const map = new Map<string, CscService>();
    for (const s of baseServices) map.set(s.id, s);
    for (const ov of cloudServiceOverrides) {
      const prev = map.get(ov.id);
      map.set(ov.id, prev ? { ...prev, ...ov } : ov);
    }
    return dedupeServicesByNormalizedName(Array.from(map.values())).masters;
  }, [baseServices, cloudServiceOverrides]);

  const orders = useMemo(() => {
    const map = new Map<string, CscOrderRecord>();
    for (const o of baseOrders) map.set(o.orderId, o);
    for (const o of cloudOrders) map.set(o.orderId, o);
    return Array.from(map.values()).sort((a, b) =>
      String(b.createdAt || b.orderDate || '').localeCompare(String(a.createdAt || a.orderDate || ''))
    );
  }, [baseOrders, cloudOrders]);

  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [search, setSearch] = useState('');

  // Multi-Service Order Builder
  const [builderOpen, setBuilderOpen] = useState(false);
  const { records: blockMasterRecords } = useBlockMunicipalityMaster();
  const [custName, setCustName] = useState('');
  const [custMobile, setCustMobile] = useState('');
  const [custAddress, setCustAddress] = useState('');
  const [custDistrict, setCustDistrict] = useState('North 24 Parganas');
  const [custAreaType, setCustAreaType] = useState<'' | BlockAreaType>('');
  const [custBlockId, setCustBlockId] = useState('');
  const [custBlock, setCustBlock] = useState('');
  const [svcSearch, setSvcSearch] = useState('');
  const [cart, setCart] = useState<Array<{ service: CscService; quantity: number }>>([]);
  const [discountType, setDiscountType] = useState<DiscountType>('FLAT');
  const [discountValue, setDiscountValue] = useState('0');
  const [discountReason, setDiscountReason] = useState('');
  const [advancePay, setAdvancePay] = useState('0');
  const [payMethod, setPayMethod] = useState('Cash');
  const [payRef, setPayRef] = useState('');
  const [adminRemarks, setAdminRemarks] = useState('');
  const [ekycMethod, setEkycMethod] = useState<CscOrderRecord['ekycMethod']>('Not Applicable');
  const [submitting, setSubmitting] = useState(false);
  const [orderError, setOrderError] = useState<string | null>(null);

  // Order Detail / Status / Payment / Docs
  const [selectedOrder, setSelectedOrder] = useState<CscOrderRecord | null>(null);
  const [nextStatus, setNextStatus] = useState<CscApplicationStatus>('Processing');
  const [statusRemarks, setStatusRemarks] = useState('');
  const [externalAckNo, setExternalAckNo] = useState('');
  const [collectAmt, setCollectAmt] = useState('');
  const [collectType, setCollectType] = useState<CscPaymentEntry['paymentType']>('Due Collection');
  const [collectMethod, setCollectMethod] = useState('Cash');

  // Document Upload inside selectedOrder
  const [docCategory, setDocCategory] = useState('Aadhaar / Identity Proof (Masked)');
  const [docName, setDocName] = useState('');
  const [docMime, setDocMime] = useState('application/pdf');
  const [docBase64, setDocBase64] = useState('');
  const [docFile, setDocFile] = useState<File | null>(null);

  // Admin Custom Payment Method
  const [newMethodName, setNewMethodName] = useState('');
  const [receiptPreview, setReceiptPreview] = useState<CscReceiptPayload | null>(null);

  const isAdmin = currentUser.role === 'ADMIN';

  const onShowToastRef = useRef(onShowToast);
  onShowToastRef.current = onShowToast;
  const onConsumeInitialServiceRef = useRef(onConsumeInitialService);
  onConsumeInitialServiceRef.current = onConsumeInitialService;
  const hasLoadedRef = useRef(false);
  const selectedOrderIdRef = useRef<string | null>(selectedOrder?.orderId ?? null);
  selectedOrderIdRef.current = selectedOrder?.orderId ?? null;
  const orderDraftKey = `csc_order_builder_${currentUser.userId || 'anon'}`;

  const loadData = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = opts?.silent ?? hasLoadedRef.current;
    if (!silent) {
      setLoading(true);
    }
    try {
      const [svcRes, ordRes, docRes, pmRes] = await Promise.all([
        cscApi.getServices(),
        cscApi.getCscOrders(),
        cscApi.getCscDocuments(),
        cscApi.getPaymentMethods(),
      ]);
      setBaseServices(svcRes.data);
      setBaseOrders(ordRes.data);
      setDocuments(docRes.data);
      setPaymentMethods(pmRes.data);
      hasLoadedRef.current = true;
      if (selectedOrderIdRef.current) {
        const refreshed = ordRes.data.find((o) => o.orderId === selectedOrderIdRef.current);
        if (refreshed) {
          setSelectedOrder((prev) =>
            prev &&
            prev.orderId === refreshed.orderId &&
            prev.updatedAt === refreshed.updatedAt &&
            prev.applicationStatus === refreshed.applicationStatus &&
            prev.paymentStatus === refreshed.paymentStatus
              ? prev
              : refreshed
          );
        }
      }
    } catch (err) {
      onShowToastRef.current('error', 'Failed to load CSC Orders', extractFriendlyErrorMessage(err));
    } finally {
      if (!silent) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadData({ silent: hasLoadedRef.current });
  }, [loadData]);

  const activeSessionUid =
    cloudSync.sessionUserId || currentUser.firebaseUid || currentUser.userId || null;

  useEffect(() => {
    if (!activeSessionUid) return;
    const unsubOrders = subscribeCscOrdersFromFirestore((items) => setCloudOrders(items));
    const unsubCatalog = subscribeCscOverridesFromFirestore(
      () => {},
      (svcs) => setCloudServiceOverrides(svcs)
    );
    const unsubDocs = subscribeCscDocumentsFromFirestore((cloudDocs) => {
      setDocuments((prev) => {
        const merged = new Map<string, CscDocumentRecord>();
        for (const d of prev) merged.set(d.docId, d);
        for (const d of cloudDocs) merged.set(d.docId, d);
        return Array.from(merged.values());
      });
    });
    return () => {
      unsubOrders();
      unsubCatalog();
      unsubDocs();
    };
  }, [activeSessionUid]);

  useEffect(() => {
    if (!selectedOrder) return;
    const synced = orders.find((o) => o.orderId === selectedOrder.orderId);
    if (
      synced &&
      (synced.updatedAt !== selectedOrder.updatedAt ||
        synced.applicationStatus !== selectedOrder.applicationStatus ||
        synced.paymentStatus !== selectedOrder.paymentStatus ||
        (synced.payments?.length ?? 0) !== (selectedOrder.payments?.length ?? 0))
    ) {
      setSelectedOrder(synced);
    }
  }, [orders, selectedOrder]);

  useEffect(() => {
    if (initialServiceId && services.length > 0) {
      const found = services.find((s) => s.id === initialServiceId);
      if (found) {
        setBuilderOpen(true);
        if (found.rateConfigured) {
          setCart([{ service: found, quantity: 1 }]);
        } else {
          onShowToastRef.current('error', 'Rate Not Configured', `${found.name} has blank rates. Configure rate first.`);
        }
      }
      onConsumeInitialServiceRef.current?.();
    }
  }, [initialServiceId, services]);

  const openOrderBuilder = useCallback(() => {
    type CscOrderBuilderDraft = {
      custName?: string;
      custMobile?: string;
      custAddress?: string;
      custDistrict?: string;
      custAreaType?: '' | BlockAreaType;
      custBlockId?: string;
      custBlock?: string;
      cartItems?: Array<{ serviceId: string; quantity: number }>;
      discountType?: DiscountType;
      discountValue?: string;
      discountReason?: string;
      advancePay?: string;
      payMethod?: string;
      payRef?: string;
      adminRemarks?: string;
      ekycMethod?: CscOrderRecord['ekycMethod'];
    };
    const draft = loadFormDraft<CscOrderBuilderDraft>(orderDraftKey);
    if (draft) {
      if (draft.custName !== undefined) setCustName(draft.custName);
      if (draft.custMobile !== undefined) setCustMobile(draft.custMobile);
      if (draft.custAddress !== undefined) setCustAddress(draft.custAddress);
      if (draft.custDistrict !== undefined) setCustDistrict(draft.custDistrict);
      if (draft.custAreaType !== undefined) setCustAreaType(draft.custAreaType);
      if (draft.custBlockId !== undefined) setCustBlockId(draft.custBlockId);
      if (draft.custBlock !== undefined) setCustBlock(draft.custBlock);
      if (Array.isArray(draft.cartItems) && draft.cartItems.length > 0 && services.length > 0) {
        const restoredCart: Array<{ service: CscService; quantity: number }> = [];
        for (const item of draft.cartItems) {
          const svc = services.find((s) => s.id === item.serviceId);
          if (svc) restoredCart.push({ service: svc, quantity: Math.max(1, item.quantity || 1) });
        }
        if (restoredCart.length > 0) setCart(restoredCart);
      }
      if (draft.discountType !== undefined) setDiscountType(draft.discountType);
      if (draft.discountValue !== undefined) setDiscountValue(draft.discountValue);
      if (draft.discountReason !== undefined) setDiscountReason(draft.discountReason);
      if (draft.advancePay !== undefined) setAdvancePay(draft.advancePay);
      if (draft.payMethod !== undefined) setPayMethod(draft.payMethod);
      if (draft.payRef !== undefined) setPayRef(draft.payRef);
      if (draft.adminRemarks !== undefined) setAdminRemarks(draft.adminRemarks);
      if (draft.ekycMethod !== undefined) setEkycMethod(draft.ekycMethod);
    }
    setOrderError(null);
    setBuilderOpen(true);
  }, [orderDraftKey, services]);

  useEffect(() => {
    if (!builderOpen) return;
    const hasDraft = Boolean(
      custName.trim() ||
        custMobile.trim() ||
        custAddress.trim() ||
        cart.length > 0 ||
        adminRemarks.trim()
    );
    if (!hasDraft) return;
    saveFormDraft(orderDraftKey, {
      custName,
      custMobile,
      custAddress,
      custDistrict,
      custAreaType,
      custBlockId,
      custBlock,
      cartItems: cart.map((c) => ({ serviceId: c.service.id, quantity: c.quantity })),
      discountType,
      discountValue,
      discountReason,
      advancePay,
      payMethod,
      payRef,
      adminRemarks,
      ekycMethod,
    });
  }, [
    builderOpen,
    orderDraftKey,
    custName,
    custMobile,
    custAddress,
    custDistrict,
    custAreaType,
    custBlockId,
    custBlock,
    cart,
    discountType,
    discountValue,
    discountReason,
    advancePay,
    payMethod,
    payRef,
    adminRemarks,
    ekycMethod,
  ]);

  const configuredServices = useMemo(
    () =>
      services.filter(
        (s) =>
          s.rateConfigured &&
          s.active &&
          s.availability === 'Available' &&
          (!svcSearch.trim() ||
            s.name.toLowerCase().includes(svcSearch.toLowerCase()) ||
            s.categoryName.toLowerCase().includes(svcSearch.toLowerCase()) ||
            s.code.toLowerCase().includes(svcSearch.toLowerCase()))
      ),
    [services, svcSearch]
  );

  const cartTotals = useMemo(() => {
    const sc = cart.reduce((s, c) => s + (c.service.serviceCharge || 0) * c.quantity, 0);
    const gf = cart.reduce((s, c) => s + (c.service.govtFee || 0) * c.quantity, 0);
    const subtotal = sc + gf;
    const billing = calculateDiscountedBilling({
      subtotal,
      discountType,
      discountValue: Number(discountValue) || 0,
      maxDiscountPercent,
    });
    return {
      serviceCharge: sc,
      govtFee: gf,
      ...billing,
      total: billing.netPayable,
    };
  }, [cart, discountType, discountValue, maxDiscountPercent]);

  const filteredOrders = useMemo(() => {
    const q = search.trim().toLowerCase();
    return orders.filter((o) => {
      if (statusFilter !== 'ALL' && o.applicationStatus !== statusFilter) return false;
      if (
        q &&
        !o.orderId.toLowerCase().includes(q) &&
        !o.customerName.toLowerCase().includes(q) &&
        !o.mobile.toLowerCase().includes(q) &&
        !o.selectedServiceName.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [orders, statusFilter, search]);

  const handleCreateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setOrderError(null);
    if (!custName.trim() || custMobile.trim().length < 10) {
      const msg = 'Customer Name and a valid 10-digit Mobile Number are required.';
      setOrderError(msg);
      onShowToast('error', 'Validation Failed', msg);
      return;
    }
    if (cart.length === 0) {
      const msg = 'Select at least one configured service before creating the order.';
      setOrderError(msg);
      onShowToast('error', 'Select at least one configured service');
      return;
    }
    if (cartTotals.exceedsMaxCap) {
      const msg = `Discount (${cartTotals.effectiveDiscountPercent}%) exceeds configured cap (${maxDiscountPercent}%).`;
      setOrderError(msg);
      onShowToast('error', 'Discount Exceeds Limit', msg);
      return;
    }
    setSubmitting(true);
    try {
      const adv = Math.max(0, Number(advancePay || 0));
      let createdOrder: CscOrderRecord;
      try {
        const res = await cscApi.createCscOrder({
          customerName: custName.trim(),
          mobile: custMobile.trim(),
          address: custAddress.trim(),
          district: custDistrict.trim(),
          areaType: custAreaType || undefined,
          blockMunicipalityId: custBlockId || undefined,
          blockOrMunicipality: custBlock.trim() || undefined,
          items: cart.map((c) => ({ serviceId: c.service.id, quantity: c.quantity })),
          discountType: cartTotals.discountType,
          discountValue: cartTotals.discountValue,
          discountAmount: cartTotals.discountAmount,
          discountReason: cartTotals.discountAmount > 0 ? discountReason.trim() : undefined,
          advancePayment: adv,
          paymentMethod: payMethod,
          paymentReference: payRef.trim(),
          adminRemarks: adminRemarks.trim(),
          ekycMethod,
        });
        createdOrder = res.data;
      } catch (apiErr) {
        const apiMsg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
        const allConfiguredInUi = cart.every(
          (c) => c.service.rateConfigured && c.service.totalAmount !== null
        );
        const isColdStartServiceMismatch =
          allConfiguredInUi &&
          (apiMsg.includes('not found') ||
            apiMsg.includes('rate not configured') ||
            apiMsg.includes('blank') ||
            apiMsg.includes('404'));
        if (!isColdStartServiceMismatch) {
          throw apiErr;
        }
        const nowIso = new Date().toISOString();
        const orderId = `CSCO-${Date.now().toString(36).toUpperCase()}`;
        const items: CscOrderItemSnapshot[] = cart.map((c, idx) => {
          const sc = c.service.serviceCharge || 0;
          const gf = c.service.govtFee || 0;
          const unitTotal = sc + gf;
          const lineSC = sc * c.quantity;
          const lineGF = gf * c.quantity;
          return {
            lineId: `${orderId}-L${idx + 1}`,
            serviceId: c.service.id,
            serviceCode: c.service.code,
            serviceName: c.service.name,
            categoryId: c.service.categoryId,
            categoryName: c.service.categoryName,
            quantity: c.quantity,
            unitType: c.service.unitType || 'Per Application',
            serviceChargeSnapshot: sc,
            govtFeeSnapshot: gf,
            unitTotalSnapshot: unitTotal,
            lineServiceCharge: lineSC,
            lineGovtFee: lineGF,
            lineTotal: unitTotal * c.quantity,
            rateEffectiveDate: c.service.effectiveDate,
          };
        });
        const totalSC = items.reduce((s, it) => s + it.lineServiceCharge, 0);
        const totalGF = items.reduce((s, it) => s + it.lineGovtFee, 0);
        const subtotal = totalSC + totalGF;
        const billing = calculateDiscountedBilling({
          subtotal,
          discountType,
          discountValue: Number(discountValue) || 0,
          maxDiscountPercent,
        });
        const grandTotal = billing.netPayable;
        const paidNow = Math.min(grandTotal, adv);
        const remaining = Math.max(0, grandTotal - paidNow);
        const payments: CscPaymentEntry[] =
          paidNow > 0
            ? [
                {
                  receiptNumber: `CSCR-${Date.now().toString(36).toUpperCase()}`,
                  orderId,
                  orderType: 'CSC_ORDER',
                  customerId: `WALKIN-${custMobile.trim().slice(-4)}`,
                  customerName: custName.trim(),
                  mobile: custMobile.trim(),
                  amount: paidNow,
                  paymentType: paidNow >= grandTotal ? 'Full' : 'Advance',
                  paymentMethod: payMethod,
                  paymentReference: payRef.trim(),
                  paymentDate: nowIso.slice(0, 10),
                  operatorId: currentUser.userId,
                  operatorName: currentUser.fullName,
                  remarks: adminRemarks.trim(),
                  reprintCount: 0,
                  createdAt: nowIso,
                },
              ]
            : [];
        createdOrder = {
          id: orderId,
          orderId,
          customerId: `WALKIN-${custMobile.trim().slice(-4)}`,
          customerName: custName.trim(),
          mobile: custMobile.trim(),
          selectedCategoryId: cart[0].service.categoryId,
          selectedCategoryName: cart[0].service.categoryName,
          selectedServiceId: cart[0].service.id,
          selectedServiceName:
            cart.length > 1
              ? `${cart[0].service.name} (+${cart.length - 1} more)`
              : cart[0].service.name,
          items,
          applicationDetails: {
            address: custAddress.trim(),
            district: custDistrict.trim(),
            ...(custAreaType ? { areaType: custAreaType } : {}),
            ...(custBlockId ? { blockMunicipalityId: custBlockId } : {}),
            blockOrMunicipality: custBlock.trim(),
          },
          ...(custAreaType ? { areaType: custAreaType } : {}),
          ...(custBlockId ? { blockMunicipalityId: custBlockId } : {}),
          ...(custBlock.trim() ? { blockOrMunicipality: custBlock.trim() } : {}),
          documents: [],
          serviceCharge: totalSC,
          govtFee: totalGF,
          subtotalAmount: billing.subtotal,
          discountType: billing.discountType,
          discountValue: billing.discountValue,
          discountAmount: billing.discountAmount,
          discountReason: billing.discountAmount > 0 ? discountReason.trim() || undefined : undefined,
          totalAmount: grandTotal,
          advancePayment: paidNow,
          additionalPayments: 0,
          refundedAmount: 0,
          totalPaid: paidNow,
          remainingDue: remaining,
          orderDate: nowIso.slice(0, 10),
          applicationStatus: 'Submitted',
          paymentStatus: paidNow >= grandTotal ? 'Paid' : paidNow > 0 ? 'Partial' : 'Unpaid',
          operatorId: currentUser.userId,
          operatorName: currentUser.fullName,
          adminRemarks: adminRemarks.trim(),
          moduleTag: cart[0].service.moduleTag || 'GENERAL',
          ekycMethod,
          ekycStatus: ekycMethod === 'Not Applicable' ? 'Not Applicable' : 'Pending',
          payments,
          statusHistory: [
            {
              id: `ST-${Date.now().toString(36).toUpperCase()}`,
              previousStatus: null,
              newStatus: 'Submitted',
              changedBy: currentUser.userId,
              changedAt: nowIso,
              remarks: adminRemarks.trim() || 'Order created',
            },
          ],
          createdAt: nowIso,
          updatedAt: nowIso,
        };
      }

      const savedOrder = await saveCscOrderToFirestore(createdOrder);
      setCloudOrders((prev) => [savedOrder, ...prev.filter((o) => o.orderId !== savedOrder.orderId)]);
      onShowToast(
        'success',
        'CSC Order Saved',
        `${savedOrder.orderId} · Total ${formatINR(savedOrder.totalAmount)} synced to cloud.`
      );
      clearFormDraft(orderDraftKey);
      setBuilderOpen(false);
      setCart([]);
      setCustName('');
      setCustMobile('');
      setCustAddress('');
      setCustAreaType('');
      setCustBlockId('');
      setCustBlock('');
      setDiscountType('FLAT');
      setDiscountValue('0');
      setDiscountReason('');
      setAdvancePay('0');
      setSelectedOrder(savedOrder);
      void loadData({ silent: true });
      emitApiSyncTopic([API_SYNC_TOPICS.csc, API_SYNC_TOPICS.reports]);
      void refreshUnifiedStats();
    } catch (err) {
      const msg = extractFriendlyErrorMessage(err, 'Unable to create CSC order.');
      setOrderError(msg);
      onShowToast('error', 'Order Blocked', msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateStatus = async () => {
    if (!selectedOrder) return;
    try {
      let updatedOrder: CscOrderRecord;
      try {
        const res = await cscApi.updateCscOrderStatus(selectedOrder.orderId, {
          status: nextStatus,
          remarks: statusRemarks,
          externalAckNo: externalAckNo || undefined,
        });
        updatedOrder = res.data;
      } catch (apiErr) {
        const apiMsg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
        if (!apiMsg.includes('not found') && !apiMsg.includes('404')) throw apiErr;
        const nowIso = new Date().toISOString();
        updatedOrder = {
          ...selectedOrder,
          applicationStatus: nextStatus,
          externalAckNo: externalAckNo || selectedOrder.externalAckNo,
          adminRemarks: statusRemarks || selectedOrder.adminRemarks,
          statusHistory: [
            ...(selectedOrder.statusHistory || []),
            {
              id: `ST-${Date.now().toString(36).toUpperCase()}`,
              previousStatus: selectedOrder.applicationStatus,
              newStatus: nextStatus,
              changedBy: currentUser.userId,
              changedAt: nowIso,
              remarks: statusRemarks || 'Status updated',
            },
          ],
          updatedAt: nowIso,
        };
      }
      const savedOrder = await saveCscOrderToFirestore(updatedOrder);
      setCloudOrders((prev) => [savedOrder, ...prev.filter((o) => o.orderId !== savedOrder.orderId)]);
      setSelectedOrder(savedOrder);
      onShowToast('success', 'Status Updated', `${savedOrder.orderId} → ${savedOrder.applicationStatus}`);
      setStatusRemarks('');
      void loadData();
      emitApiSyncTopic([API_SYNC_TOPICS.csc, API_SYNC_TOPICS.reports]);
      void refreshUnifiedStats();
    } catch (err) {
      onShowToast('error', 'Status Update Failed', extractFriendlyErrorMessage(err));
    }
  };

  const handleCollectPayment = async () => {
    if (!selectedOrder) return;
    const amt = Number(collectAmt);
    if (!Number.isFinite(amt) || amt <= 0) {
      onShowToast('error', 'Enter a positive payment amount');
      return;
    }
    try {
      let updatedOrder: CscOrderRecord;
      let receiptNo = '';
      try {
        const res = await cscApi.collectCscOrderPayment(selectedOrder.orderId, {
          amount: amt,
          paymentType: collectType,
          paymentMethod: collectMethod,
        });
        updatedOrder = res.data.order;
        receiptNo = res.data.receipt.receiptNumber;
      } catch (apiErr) {
        const apiMsg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
        if (!apiMsg.includes('not found') && !apiMsg.includes('404')) throw apiErr;
        const nowIso = new Date().toISOString();
        receiptNo = `CSCR-${Date.now().toString(36).toUpperCase()}`;
        const entry: CscPaymentEntry = {
          receiptNumber: receiptNo,
          orderId: selectedOrder.orderId,
          orderType: 'CSC_ORDER',
          customerId: selectedOrder.customerId,
          customerName: selectedOrder.customerName,
          mobile: selectedOrder.mobile,
          amount: amt,
          paymentType: collectType,
          paymentMethod: collectMethod,
          paymentReference: '',
          paymentDate: nowIso.slice(0, 10),
          operatorId: currentUser.userId,
          operatorName: currentUser.fullName,
          remarks: '',
          reprintCount: 0,
          createdAt: nowIso,
        };
        const isRefund = collectType === 'Refund';
        const nextTotalPaid = isRefund
          ? Math.max(0, selectedOrder.totalPaid - amt)
          : selectedOrder.totalPaid + amt;
        const nextRefunded = isRefund ? selectedOrder.refundedAmount + amt : selectedOrder.refundedAmount;
        const nextRemaining = Math.max(0, selectedOrder.totalAmount - nextTotalPaid);
        updatedOrder = {
          ...selectedOrder,
          additionalPayments: isRefund
            ? selectedOrder.additionalPayments
            : selectedOrder.additionalPayments + amt,
          refundedAmount: nextRefunded,
          totalPaid: nextTotalPaid,
          remainingDue: nextRemaining,
          paymentStatus: isRefund
            ? nextTotalPaid === 0
              ? 'Refunded'
              : 'Partial'
            : nextRemaining <= 0
              ? 'Paid'
              : 'Partial',
          payments: [...(selectedOrder.payments || []), entry],
          updatedAt: nowIso,
        };
      }
      const savedOrder = await saveCscOrderToFirestore(updatedOrder);
      setCloudOrders((prev) => [savedOrder, ...prev.filter((o) => o.orderId !== savedOrder.orderId)]);
      setSelectedOrder(savedOrder);
      setCollectAmt('');
      onShowToast('success', 'Transaction Recorded', `Receipt ${receiptNo} synced to cloud.`);
      void loadData();
      emitApiSyncTopic([API_SYNC_TOPICS.csc, API_SYNC_TOPICS.payments, API_SYNC_TOPICS.reports]);
      void refreshUnifiedStats();
    } catch (err) {
      onShowToast('error', 'Payment Error', extractFriendlyErrorMessage(err));
    }
  };

  const handleUploadDoc = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedOrder) return;
    if (!docFile && !docBase64) {
      onShowToast('error', 'Attachment Required', 'Select a PDF, JPG, or PNG file to upload.');
      return;
    }
    try {
      const targetName = docName || docFile?.name || 'Customer Document';
      const cloudFile = await uploadAttachmentToFirebaseStorage({
        file: docFile,
        base64: docBase64 || undefined,
        folder: `csc-documents/${selectedOrder.customerId}/${selectedOrder.orderId}`,
        fileName: targetName,
        contentType: docFile?.type || docMime,
      });

      let uploadedDoc: CscDocumentRecord;
      try {
        const res = await cscApi.uploadCscDocument({
          customerId: selectedOrder.customerId,
          orderId: selectedOrder.orderId,
          category: docCategory,
          docName: targetName,
          mimeType: cloudFile.mimeType || docMime,
          fileSizeBytes: cloudFile.fileSizeBytes,
          storageUrl: cloudFile.downloadUrl,
          storagePath: cloudFile.storagePath,
        });
        uploadedDoc = res.data;
      } catch (apiErr) {
        const apiMsg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
        if (!apiMsg.includes('not found') && !apiMsg.includes('404')) throw apiErr;
        const nowIso = new Date().toISOString();
        uploadedDoc = {
          docId: `DOC-${Date.now().toString(36).toUpperCase()}`,
          customerId: selectedOrder.customerId,
          orderId: selectedOrder.orderId,
          category: docCategory,
          docName: targetName,
          mimeType: cloudFile.mimeType || docMime,
          fileSizeBytes: cloudFile.fileSizeBytes,
          storageUrl: cloudFile.downloadUrl,
          storagePath: cloudFile.storagePath,
          verificationStatus: 'Pending',
          uploadedBy: currentUser.userId,
          uploadedAt: nowIso,
          auditTrail: [
            {
              id: `DA-${Date.now().toString(36).toUpperCase()}`,
              action: 'UPLOADED',
              actorId: currentUser.userId,
              note: 'Uploaded via CSC order desk',
              at: nowIso,
            },
          ],
        };
      }
      const docMeta: CscDocumentRecord = {
        ...uploadedDoc,
        storageUrl: cloudFile.downloadUrl,
        storagePath: cloudFile.storagePath,
        contentBase64: undefined,
      };
      const savedDoc = await saveCscDocumentToFirestore(docMeta);
      const updatedOrder: CscOrderRecord = {
        ...selectedOrder,
        documents: [...(selectedOrder.documents || []).filter((d) => d.docId !== savedDoc.docId), savedDoc],
        updatedAt: new Date().toISOString(),
      };
      const savedOrder = await saveCscOrderToFirestore(updatedOrder);
      setCloudOrders((prev) => [savedOrder, ...prev.filter((o) => o.orderId !== savedOrder.orderId)]);
      setSelectedOrder(savedOrder);
      setDocuments((prev) => [savedDoc, ...prev.filter((d) => d.docId !== savedDoc.docId)]);
      onShowToast('success', 'Uploaded to Firebase Storage & Synced', savedDoc.docName);
      setDocName('');
      setDocBase64('');
      setDocFile(null);
      void loadData();
    } catch (err) {
      onShowToast('error', 'Upload Failed', extractFriendlyErrorMessage(err));
    }
  };

  const handlePrintReceipt = async (receiptNumber: string) => {
    try {
      const res = await cscApi.reprintReceipt(receiptNumber);
      setReceiptPreview(res.data);
    } catch (err) {
      const matchedOrder = orders.find((o) =>
        o.payments.some((p) => p.receiptNumber === receiptNumber)
      );
      const matchedPayment = matchedOrder?.payments.find((p) => p.receiptNumber === receiptNumber);
      if (matchedOrder && matchedPayment) {
        setReceiptPreview({
          receipt: matchedPayment,
          center: {
            name: 'MUN COMPUTER',
            address: 'Authorized CSC & Citizen Services Center',
            mobile: '',
            email: '',
            website: '',
          },
          orderSummary: {
            orderId: matchedOrder.orderId,
            customerName: matchedOrder.customerName,
            mobile: matchedOrder.mobile,
            items: matchedOrder.items.map((it) => ({
              name: it.serviceName,
              qty: it.quantity,
              serviceCharge: it.serviceChargeSnapshot,
              govtFee: it.govtFeeSnapshot,
              total: it.lineTotal,
            })),
            subtotalAmount:
              matchedOrder.subtotalAmount ??
              matchedOrder.totalAmount + (matchedOrder.discountAmount || 0),
            discountType: matchedOrder.discountType,
            discountValue: matchedOrder.discountValue,
            discountAmount: matchedOrder.discountAmount,
            discountReason: matchedOrder.discountReason,
            totalAmount: matchedOrder.totalAmount,
            paidAmount: matchedOrder.totalPaid,
            remainingDue: matchedOrder.remainingDue,
          },
        });
        return;
      }
      onShowToast('error', 'Receipt Error', extractFriendlyErrorMessage(err));
    }
  };

  const orderDocs = useMemo(() => {
    if (!selectedOrder) return [];
    const map = new Map<string, CscDocumentRecord>();
    for (const d of documents) {
      if (d.orderId === selectedOrder.orderId || d.customerId === selectedOrder.customerId) {
        map.set(d.docId, d);
      }
    }
    for (const d of selectedOrder.documents || []) {
      map.set(d.docId, d);
    }
    return Array.from(map.values());
  }, [documents, selectedOrder]);

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-white">
            CSC Orders, 17-Status Workflow &amp; Private Document Vault
          </h2>
          <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-1">
            Multi-service orders with immutable rate snapshots, partial/due collection, refunds, A4 receipts, and private document verification.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Button
            type="button"
            variant="primary"
            size="sm"
            icon={<Plus className="h-3.5 w-3.5" />}
            onClick={openOrderBuilder}
          >
            New CSC Service Order
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => void loadData({ silent: false })} loading={loading} icon={<RefreshCw className="h-3.5 w-3.5" />}>
            Refresh
          </Button>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-3.5 flex flex-col sm:flex-row items-stretch sm:items-center gap-3 text-xs">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search Order ID, Customer Name, Mobile, Service..."
          className="flex-1 h-9 px-3 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
        />
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="h-9 px-2.5 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
        >
          <option value="ALL">All 17 Application Statuses</option>
          {ALL_CSC_APPLICATION_STATUSES.map((st) => (
            <option key={st} value={st}>
              {st}
            </option>
          ))}
        </select>
      </div>

      {/* Orders Grid + Detail Drawer */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div className={`${selectedOrder ? 'lg:col-span-7' : 'lg:col-span-12'} bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden`}>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
                <tr>
                  <th className="px-3.5 py-2.5">Order / Customer</th>
                  <th className="px-3.5 py-2.5">Service Snapshot</th>
                  <th className="px-3.5 py-2.5">Status</th>
                  <th className="px-3.5 py-2.5 text-right">Total / Due</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                {filteredOrders.map((o) => (
                  <tr
                    key={o.orderId}
                    onClick={() => {
                      setSelectedOrder(o);
                      setNextStatus(o.applicationStatus);
                      setExternalAckNo(o.externalAckNo || '');
                    }}
                    className={`cursor-pointer hover:bg-neutral-50 dark:hover:bg-neutral-800/40 ${
                      selectedOrder?.orderId === o.orderId ? 'bg-neutral-100/80 dark:bg-neutral-800/60' : ''
                    }`}
                  >
                    <td className="px-3.5 py-2.5">
                      <div className="font-mono font-semibold text-neutral-950 dark:text-white">{o.orderId}</div>
                      <div className="text-neutral-700 dark:text-neutral-300">{o.customerName}</div>
                      <div className="font-mono text-[11px] text-neutral-500">{o.mobile}</div>
                    </td>
                    <td className="px-3.5 py-2.5">
                      <div className="font-medium text-neutral-950 dark:text-white">{o.selectedServiceName}</div>
                      <div className="text-[11px] text-neutral-500">
                        {o.items.length} line(s) · {formatDateIST(o.orderDate)}
                      </div>
                    </td>
                    <td className="px-3.5 py-2.5">
                      <StatusText status={o.applicationStatus} />
                      <div className="text-[11px] font-mono text-neutral-500 mt-0.5">{o.paymentStatus}</div>
                    </td>
                    <td className="px-3.5 py-2.5 text-right font-mono tabular-nums">
                      <div className="font-semibold">{formatINR(o.totalAmount)}</div>
                      <div className={`text-[11px] ${o.remainingDue > 0 ? 'text-amber-700' : 'text-emerald-700'}`}>
                        Due {formatINR(o.remainingDue)}
                      </div>
                    </td>
                  </tr>
                ))}
                {filteredOrders.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-4 py-10 text-center text-neutral-500">
                      No CSC service orders recorded yet. Click "New CSC Service Order" to begin.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Order Detail / Workflow / Payments / Vault */}
        {selectedOrder && (
          <div className="lg:col-span-5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-4 text-xs">
            <div className="flex items-start justify-between border-b border-neutral-200 dark:border-neutral-800 pb-3">
              <div>
                <div className="font-mono text-sm font-bold text-neutral-950 dark:text-white">
                  {selectedOrder.orderId}
                </div>
                <div className="text-neutral-600 dark:text-neutral-300">
                  {selectedOrder.customerName} · {selectedOrder.mobile}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedOrder(null)}
                className="text-neutral-500 hover:text-neutral-950 dark:hover:text-white cursor-pointer"
              >
                Close
              </button>
            </div>

            {/* Immutable Snapshot Lines */}
            <div className="space-y-1.5">
              <div className="font-semibold text-neutral-800 dark:text-neutral-200">
                Immutable Rate Snapshots
              </div>
              {selectedOrder.items.map((it) => (
                <div key={it.lineId} className="p-2 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 flex justify-between gap-2">
                  <div>
                    <div className="font-medium">{it.serviceName}</div>
                    <div className="text-[11px] font-mono text-neutral-500">
                      {it.quantity} × {it.unitType} (SC {formatINR(it.serviceChargeSnapshot)} + GF {formatINR(it.govtFeeSnapshot)})
                    </div>
                  </div>
                  <div className="font-mono font-semibold shrink-0">{formatINR(it.lineTotal)}</div>
                </div>
              ))}
            </div>

            {/* 17-Status Workflow */}
            <div className="p-3 rounded border border-neutral-200 dark:border-neutral-800 space-y-2">
              <div className="font-semibold">Progress Application Status (17 Stages)</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <select
                  value={nextStatus}
                  onChange={(e) => setNextStatus(e.target.value as CscApplicationStatus)}
                  className="h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                >
                  {ALL_CSC_APPLICATION_STATUSES.map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={externalAckNo}
                  onChange={(e) => setExternalAckNo(e.target.value)}
                  placeholder="Govt Portal Ack No."
                  className="h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                />
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={statusRemarks}
                  onChange={(e) => setStatusRemarks(e.target.value)}
                  placeholder="Status remarks..."
                  className="flex-1 h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                />
                <Button variant="primary" size="sm" onClick={handleUpdateStatus}>
                  Update Status
                </Button>
              </div>
            </div>

            {/* Payment & Refund Collector + Receipts */}
            <div className="p-3 rounded border border-neutral-200 dark:border-neutral-800 space-y-2">
              <div className="flex items-center justify-between font-semibold">
                <span className="flex items-center gap-1.5">
                  <Wallet className="h-3.5 w-3.5" /> Payments &amp; Due ({formatINR(selectedOrder.remainingDue)} Due)
                </span>
                <span className="font-mono">{selectedOrder.paymentStatus}</span>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <input
                  type="number"
                  min="1"
                  step="0.01"
                  value={collectAmt}
                  onChange={(e) => setCollectAmt(e.target.value)}
                  placeholder="Amount ₹"
                  className="h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                />
                <select
                  value={collectType}
                  onChange={(e) => setCollectType(e.target.value as CscPaymentEntry['paymentType'])}
                  className="h-8 px-1.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                >
                  <option value="Due Collection">Due Collection</option>
                  <option value="Partial">Partial</option>
                  <option value="Full">Full</option>
                  <option value="Refund">Refund</option>
                </select>
                <select
                  value={collectMethod}
                  onChange={(e) => setCollectMethod(e.target.value)}
                  className="h-8 px-1.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                >
                  {paymentMethods.map((m) => (
                    <option key={m.id} value={m.name}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
              <Button variant="secondary" size="sm" onClick={handleCollectPayment} className="w-full">
                Record Payment / Refund
              </Button>

              {selectedOrder.payments.length > 0 && (
                <div className="divide-y divide-neutral-100 dark:divide-neutral-800 pt-1">
                  {selectedOrder.payments.map((p) => (
                    <div key={p.receiptNumber} className="py-1.5 flex items-center justify-between gap-2">
                      <div>
                        <span className="font-mono font-semibold">{p.receiptNumber}</span> · {p.paymentType} ({p.paymentMethod})
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="font-mono font-semibold">{formatINR(p.amount)}</span>
                        <Button
                          variant="outline"
                          size="sm"
                          icon={<Printer className="h-3 w-3" />}
                          onClick={() => handlePrintReceipt(p.receiptNumber)}
                        >
                          Print
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Private Document Vault (Part 10) */}
            <div className="p-3 rounded border border-neutral-200 dark:border-neutral-800 space-y-2.5">
              <div className="font-semibold flex items-center gap-1.5">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
                Private Document Vault ({orderDocs.length})
              </div>

              <form onSubmit={handleUploadDoc} className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    required
                    value={docName}
                    onChange={(e) => setDocName(e.target.value)}
                    placeholder="Document Name *"
                    className="h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                  />
                  <input
                    type="text"
                    value={docCategory}
                    onChange={(e) => setDocCategory(e.target.value)}
                    placeholder="Category"
                    className="h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="file"
                    accept=".pdf,.jpg,.jpeg,.png"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      if (file.size === 0) {
                        onShowToast('error', 'Empty File', 'The selected file has 0 bytes.');
                        e.target.value = '';
                        return;
                      }
                      if (file.size > 10 * 1024 * 1024) {
                        onShowToast('error', 'File Too Large', 'Document must be 10 MB or smaller.');
                        e.target.value = '';
                        return;
                      }
                      setDocFile(file);
                      if (!docName) setDocName(file.name);
                      setDocMime(file.type || 'application/pdf');
                      setDocBase64('');
                    }}
                    className="flex-1 text-[11px]"
                  />
                  <Button type="submit" variant="outline" size="sm" icon={<Upload className="h-3 w-3" />}>
                    Upload Private Doc
                  </Button>
                </div>
              </form>

              <div className="space-y-1.5 max-h-44 overflow-y-auto">
                {orderDocs.map((d) => (
                  <div key={d.docId} className="p-2 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-medium truncate flex items-center gap-1">
                        <FileText className="h-3 w-3 shrink-0" /> {d.docName}
                      </div>
                      <div className="text-[11px] font-mono text-neutral-500">
                        {d.verificationStatus} · {formatDateTimeIST(d.uploadedAt)}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {(d.storageUrl || d.storagePath) && (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              const ok = await downloadCloudAttachment({
                                storageUrl: d.storageUrl,
                                storagePath: d.storagePath,
                                fileName: d.docName,
                                fallbackMimeType: d.mimeType,
                              });
                              if (!ok) {
                                onShowToast('error', 'Download Unavailable', 'File attachment URL is not available.');
                              }
                            } catch (err) {
                              onShowToast('error', 'Download Unavailable', extractFriendlyErrorMessage(err));
                            }
                          }}
                          title="Download Attachment"
                          className="px-2 py-1 rounded border border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300 text-[11px] cursor-pointer"
                        >
                          <Download className="h-3 w-3 inline mr-0.5" />Download
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await cscApi.verifyCscDocument(d.docId, 'Verified').catch(() => null);
                            if (selectedOrder) {
                              const updatedOrder: CscOrderRecord = {
                                ...selectedOrder,
                                documents: (selectedOrder.documents || []).map((docItem) =>
                                  docItem.docId === d.docId
                                    ? { ...docItem, verificationStatus: 'Verified' }
                                    : docItem
                                ),
                                updatedAt: new Date().toISOString(),
                              };
                              const savedOrder = await saveCscOrderToFirestore(updatedOrder);
                              setCloudOrders((prev) => [
                                savedOrder,
                                ...prev.filter((o) => o.orderId !== savedOrder.orderId),
                              ]);
                              setSelectedOrder(savedOrder);
                            }
                            onShowToast('success', 'Document Verified', d.docName);
                            void loadData();
                          } catch (err) {
                            onShowToast('error', 'Verification Failed', extractFriendlyErrorMessage(err));
                          }
                        }}
                        title="Verify Document"
                        className="px-2 py-1 rounded border border-emerald-300 text-emerald-700 dark:text-emerald-400 text-[11px] cursor-pointer"
                      >
                        <CheckCircle2 className="h-3 w-3 inline mr-0.5" />Verify
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await cscApi
                              .verifyCscDocument(d.docId, 'Re-upload Requested', 'Clear scan required')
                              .catch(() => null);
                            if (selectedOrder) {
                              const updatedOrder: CscOrderRecord = {
                                ...selectedOrder,
                                documents: (selectedOrder.documents || []).map((docItem) =>
                                  docItem.docId === d.docId
                                    ? {
                                        ...docItem,
                                        verificationStatus: 'Re-upload Requested',
                                        rejectionReason: 'Clear scan required',
                                      }
                                    : docItem
                                ),
                                updatedAt: new Date().toISOString(),
                              };
                              const savedOrder = await saveCscOrderToFirestore(updatedOrder);
                              setCloudOrders((prev) => [
                                savedOrder,
                                ...prev.filter((o) => o.orderId !== savedOrder.orderId),
                              ]);
                              setSelectedOrder(savedOrder);
                            }
                            onShowToast('info', 'Re-upload Requested', d.docName);
                            void loadData();
                          } catch (err) {
                            onShowToast('error', 'Action Failed', extractFriendlyErrorMessage(err));
                          }
                        }}
                        className="px-2 py-1 rounded border border-amber-300 text-amber-700 dark:text-amber-400 text-[11px] cursor-pointer"
                      >
                        Re-upload
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {isAdmin && (
              <div className="pt-2 border-t border-neutral-200 dark:border-neutral-800 flex items-center gap-2">
                <input
                  type="text"
                  value={newMethodName}
                  onChange={(e) => setNewMethodName(e.target.value)}
                  placeholder="Add Payment Method (e.g. GPay QR)"
                  className="flex-1 h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    if (!newMethodName.trim()) return;
                    try {
                      await cscApi.addPaymentMethod(newMethodName.trim());
                      setNewMethodName('');
                      await loadData();
                    } catch (err) {
                      onShowToast('error', 'Failed', err instanceof Error ? err.message : undefined);
                    }
                  }}
                >
                  Add Method
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Multi-Service Order Builder Modal */}
      <Modal
        isOpen={builderOpen}
        onClose={() => {
          setOrderError(null);
          setBuilderOpen(false);
        }}
        title="Create Multi-Service CSC Order"
        maxWidthClass="max-w-3xl"
      >
        <form onSubmit={handleCreateOrder} className="space-y-4 text-xs" noValidate>
          {orderError && (
            <div role="alert" className="px-3 py-2 rounded border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300">
              {orderError}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium mb-1">Customer Full Name *</label>
              <input
                type="text"
                required
                value={custName}
                onChange={(e) => setCustName(e.target.value)}
                className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Mobile Number *</label>
              <MobileNumberInput
                required
                value={custMobile}
                onChange={setCustMobile}
                aria-label="CSC customer mobile number"
              />
            </div>
            <input
              type="text"
              value={custAddress}
              onChange={(e) => setCustAddress(e.target.value)}
              placeholder="Village / Street Address"
              className="h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
            />
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 sm:col-span-2">
              <select
                aria-label="CSC Order Area Type"
                value={custAreaType}
                onChange={(e) => {
                  const nextArea = e.target.value as '' | BlockAreaType;
                  setCustAreaType(nextArea);
                  setCustBlockId('');
                  setCustBlock('');
                }}
                className="h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              >
                <option value="">Area Type (Rural / Urban)</option>
                <option value="Rural">Rural (Block)</option>
                <option value="Urban">Urban (Municipality)</option>
              </select>
              {(() => {
                const blockOptions = getBlockMunicipalityDropdownOptions(
                  blockMasterRecords,
                  custAreaType,
                  null
                );
                return (
                  <select
                    aria-label="CSC Order Block / Municipality"
                    disabled={!custAreaType}
                    value={custBlockId}
                    onChange={(e) => {
                      const chosen = blockOptions.find((opt) => opt.id === e.target.value);
                      setCustBlockId(chosen?.id || '');
                      setCustBlock(chosen?.name || '');
                    }}
                    className="h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded disabled:opacity-60"
                  >
                    <option value="">
                      {custAreaType ? 'Select Block / Municipality' : 'Select Area Type first'}
                    </option>
                    {blockOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                );
              })()}
              <input
                type="text"
                value={custDistrict}
                onChange={(e) => setCustDistrict(e.target.value)}
                placeholder="District"
                className="h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>
          </div>

          <div className="border border-neutral-200 dark:border-neutral-800 rounded p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">Add Configured-Rate Services ({configuredServices.length} ready)</span>
              <input
                type="search"
                value={svcSearch}
                onChange={(e) => setSvcSearch(e.target.value)}
                placeholder="Filter configured services..."
                className="w-56 h-8 px-2 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>
            <div className="max-h-36 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800 border border-neutral-100 dark:border-neutral-800 rounded">
              {configuredServices.slice(0, 30).map((s) => (
                <div key={s.id} className="px-2.5 py-1.5 flex items-center justify-between gap-2">
                  <div className="truncate">
                    <span className="font-medium">{s.name}</span>{' '}
                    <span className="text-neutral-500">({s.categoryName})</span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="font-mono font-semibold">{formatINR(s.totalAmount || 0)}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setCart((prev) => {
                          const existing = prev.find((p) => p.service.id === s.id);
                          if (existing) {
                            return prev.map((p) =>
                              p.service.id === s.id ? { ...p, quantity: p.quantity + 1 } : p
                            );
                          }
                          return [...prev, { service: s, quantity: 1 }];
                        })
                      }
                      className="px-2 py-0.5 rounded bg-neutral-950 text-white dark:bg-white dark:text-neutral-950 cursor-pointer"
                    >
                      + Add
                    </button>
                  </div>
                </div>
              ))}
              {configuredServices.length === 0 && (
                <div className="p-3 text-center text-amber-700 dark:text-amber-400">
                  No services have configured rates yet. Open CSC Services &amp; Rates to configure pricing first (all services initialize blank by design).
                </div>
              )}
            </div>

            {cart.length > 0 && (
              <div className="space-y-1.5 pt-2">
                {cart.map((c) => (
                  <div key={c.service.id} className="flex items-center justify-between gap-2 bg-neutral-50 dark:bg-neutral-950 px-2.5 py-1.5 rounded">
                    <span className="font-medium truncate">{c.service.name}</span>
                    <div className="flex items-center gap-2 shrink-0">
                      <input
                        type="number"
                        min="1"
                        value={c.quantity}
                        onChange={(e) =>
                          setCart((prev) =>
                            prev.map((p) =>
                              p.service.id === c.service.id
                                ? { ...p, quantity: Math.max(1, Number(e.target.value)) }
                                : p
                            )
                          )
                        }
                        className="w-16 h-7 px-1.5 font-mono text-right border border-neutral-200 dark:border-neutral-700 rounded bg-white dark:bg-neutral-900"
                      />
                      <span className="font-mono w-20 text-right">
                        {formatINR((c.service.totalAmount || 0) * c.quantity)}
                      </span>
                      <button
                        type="button"
                        onClick={() => setCart((prev) => prev.filter((p) => p.service.id !== c.service.id))}
                        className="text-red-600 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
                {/* Configurable Discount Controls */}
                <div className="p-2.5 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-neutral-700 dark:text-neutral-300">
                      Bill Discount
                      {maxDiscountPercent < 100 ? ` (Max ${maxDiscountPercent}%)` : ''}
                    </span>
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
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      type="number"
                      min="0"
                      step="0.5"
                      max={discountType === 'PERCENT' ? 100 : cartTotals.subtotal}
                      value={discountValue}
                      onChange={(e) => setDiscountValue(e.target.value)}
                      placeholder={discountType === 'PERCENT' ? 'Discount %' : 'Discount ₹'}
                      className="h-8 px-2 font-mono bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                    <input
                      type="text"
                      value={discountReason}
                      onChange={(e) => setDiscountReason(e.target.value)}
                      placeholder="Discount Reason / Note (optional)"
                      className="h-8 px-2 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  {cartTotals.exceedsMaxCap && (
                    <div className="text-[11px] text-red-600 font-medium">
                      Discount ({cartTotals.effectiveDiscountPercent}%) exceeds configured cap ({maxDiscountPercent}%).
                    </div>
                  )}
                  <div className="space-y-0.5 text-[11px] pt-1 border-t border-neutral-200 dark:border-neutral-800">
                    <div className="flex justify-between font-mono tabular-nums text-neutral-600 dark:text-neutral-400">
                      <span>Subtotal (SC {formatINR(cartTotals.serviceCharge)} + Govt {formatINR(cartTotals.govtFee)})</span>
                      <span>{formatINR(cartTotals.subtotal)}</span>
                    </div>
                    {cartTotals.discountAmount > 0 && (
                      <div className="flex justify-between font-mono tabular-nums text-rose-700 dark:text-rose-400">
                        <span>
                          Discount{discountType === 'PERCENT' ? ` (${cartTotals.discountValue}%)` : ''}
                        </span>
                        <span>-{formatINR(cartTotals.discountAmount)}</span>
                      </div>
                    )}
                    <div className="flex justify-between font-bold text-sm pt-0.5">
                      <span>Net Payable Total</span>
                      <span className="font-mono text-emerald-700 dark:text-emerald-400">
                        {formatINR(cartTotals.total)}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block font-medium mb-1">Advance / Paid Now (₹)</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={advancePay}
                onChange={(e) => setAdvancePay(e.target.value)}
                className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Payment Method</label>
              <select
                value={payMethod}
                onChange={(e) => setPayMethod(e.target.value)}
                className="w-full h-9 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              >
                {paymentMethods.map((m) => (
                  <option key={m.id} value={m.name}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-medium mb-1">e-KYC Method (PM-JAY / General)</label>
              <select
                value={ekycMethod}
                onChange={(e) => setEkycMethod(e.target.value as CscOrderRecord['ekycMethod'])}
                className="w-full h-9 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              >
                <option value="Not Applicable">Not Applicable</option>
                <option value="Aadhaar OTP">Aadhaar OTP (Client-Side Portal Only)</option>
                <option value="Face Auth">Face Auth</option>
                <option value="Fingerprint Biometric">Fingerprint Biometric</option>
                <option value="IRIS Scan">IRIS Scan</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <input
              type="text"
              value={payRef}
              onChange={(e) => setPayRef(e.target.value)}
              placeholder="Payment Ref / UTR (optional)"
              className="h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
            />
            <input
              type="text"
              value={adminRemarks}
              onChange={(e) => setAdminRemarks(e.target.value)}
              placeholder="Application remarks..."
              className="h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
            />
          </div>

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                clearFormDraft(orderDraftKey);
                setBuilderOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={submitting}>
              Create Service Order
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
