export interface UnifiedCategory {
  id: number;
  code: string;
  name: string;
  description: string;
  displayOrder: number;
  active: boolean;
  status: 'active' | 'inactive' | 'pending_approval';
  cscCategoryId?: string;
}

export interface UnifiedSubcategory {
  id: number;
  code: string;
  category_id: number;
  categoryId: number;
  categoryName: string;
  name: string;
  description: string;
  displayOrder: number;
  active: boolean;
  status: 'active' | 'inactive';
}

export interface UnifiedServiceRequiredDoc {
  id?: string;
  name: string;
  mandatory?: boolean;
}

export interface UnifiedService {
  id: string;
  serviceId: string;
  service_code: string;
  serviceCode: string;
  serialNumber?: string;
  name: string;
  category_id: number;
  categoryId: number;
  categoryCode: string;
  categoryName: string;
  subcategory_id: number | null;
  subcategoryId?: number;
  subcategoryName?: string;
  subGroup?: string;
  price: number;
  serviceCharge: number;
  govtFee: number;
  additionalCharges: number;
  serviceCost?: number;
  profitAmount?: number;
  customerCharge: number;
  totalCustomerCharge: number;
  unitType: string;
  rateConfigured: boolean;
  sla_days: number;
  slaDays: number;
  slaSummary: string;
  active: boolean;
  status: 'Active' | 'Inactive' | 'Temporarily Suspended' | 'Archived';
  availability: 'Available' | 'Unavailable';
  description: string;
  requiredDocuments: UnifiedServiceRequiredDoc[];
  cscServiceId?: string;
  cscServiceCode?: string;
  displayOrder: number;
  appointmentBookingEnabled?: boolean;
  updatedAt: string;
}

export interface UnifiedCatalogStats {
  categories: number;
  totalCategories: number;
  subcategories: number;
  totalSubcategories: number;
  total_services: number;
  totalServices: number;
  active_services: number;
  activeServices: number;
  inactive_services: number;
  inactiveServices: number;
  configuredRateServices: number;
  blankRateServices: number;
  orders?: number;
  totalOrders?: number;
  sales?: number;
  totalSales?: number;
  collection?: number;
  totalCollection?: number;
  due?: number;
  totalDue?: number;
  todaysSales?: number;
  monthlySales?: number;
  totalCustomers?: number;
}
