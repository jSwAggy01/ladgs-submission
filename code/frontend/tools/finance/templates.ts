/**
 * E-Signatures Tool — Template definitions & custom-template persistence
 *
 * Phase 4 swapped the built-in templates from hardcoded markdown stubs to real
 * editable .docx files bundled with the app. Custom templates accept either
 * .docx (preferred — opens in the editor) or .pdf (legacy — still works for
 * direct field placement) uploads.
 */

// ─── Types ───

export interface BuiltInTemplate {
  id: string;
  title: string;
  description: string;
  category: 'legal' | 'financial' | 'hr' | 'property';
  /** Phosphor icon name (used as a lookup key in the view) */
  iconKey: 'Scales' | 'Receipt' | 'House' | 'IdentificationCard' | 'Handshake' | 'ShieldCheck' | 'Warning' | 'Bank';
  /** Bundled DOCX filename inside the app's templates resource directory */
  docxFile: string;
  /** Optional preview field labels — used only as a hint in TemplateDetail */
  fields?: string[];
}

export interface CustomTemplate {
  id: string;
  title: string;
  description: string;
  /** Original uploaded filename (kept so we can show it in the UI) */
  pdfName: string;
  /** Storage path — points to a PDF or DOCX depending on `kind` */
  storagePath: string;
  /** 'pdf' is the legacy default; 'docx' enables the new editor flow */
  kind?: 'pdf' | 'docx';
  createdAt: string;
}

// ─── Built-in DOCX templates ───
// Each entry references a file in `templates/` that ships with the app via
// electron-vite's `publicDir`. Field metadata here is just a hint for the
// detail page; the canonical field list comes from parsing the DOCX in the
// editor.

export const BUILT_IN_TEMPLATES: BuiltInTemplate[] = [
  {
    id: 'nda-mutual',
    title: 'Mutual Non-Disclosure Agreement',
    description: 'Two-way confidentiality agreement protecting information shared between both parties.',
    category: 'legal',
    iconKey: 'ShieldCheck',
    docxFile: '01_NDA_Mutual.docx',
    fields: ['Effective Date', 'Party A', 'Party B', 'Business Purpose', 'Jurisdiction'],
  },
  {
    id: 'bill-of-sale',
    title: 'Bill of Sale',
    description: 'Legal transfer document confirming the sale and transfer of personal property ownership.',
    category: 'legal',
    iconKey: 'Scales',
    docxFile: '02_Bill_of_Sale.docx',
    fields: ['Seller', 'Buyer', 'Item Description', 'Sale Price', 'Date of Sale'],
  },
  {
    id: 'liability-waiver',
    title: 'Liability Waiver',
    description: 'Release form protecting against claims arising from activities, events, or services.',
    category: 'legal',
    iconKey: 'Warning',
    docxFile: '03_Liability_Waiver.docx',
    fields: ['Participant Name', 'Activity Description', 'Date', 'Emergency Contact'],
  },
  {
    id: 'invoice',
    title: 'Invoice',
    description: 'Professional billing document for goods or services with itemized line items and payment terms.',
    category: 'financial',
    iconKey: 'Receipt',
    docxFile: '04_Invoice_Template.docx',
    fields: ['Invoice Number', 'Bill To', 'Line Items', 'Total Due', 'Due Date'],
  },
  {
    id: 'purchase-order',
    title: 'Purchase Order',
    description: 'Official request document for ordering goods or services from vendors.',
    category: 'financial',
    iconKey: 'Handshake',
    docxFile: '05_Purchase_Order.docx',
    fields: ['PO Number', 'Vendor', 'Ship To', 'Line Items', 'Delivery Date'],
  },
  {
    id: 'loan-agreement',
    title: 'Loan Agreement',
    description: 'Binding terms for lending money including principal, interest, repayment schedule, and collateral.',
    category: 'financial',
    iconKey: 'Bank',
    docxFile: '06_Loan_Agreement.docx',
    fields: ['Lender', 'Borrower', 'Principal Amount', 'Interest Rate', 'Maturity Date'],
  },
  {
    id: 'lease-agreement',
    title: 'Lease Agreement',
    description: 'Comprehensive property rental terms covering duration, rent, deposits, and obligations.',
    category: 'property',
    iconKey: 'House',
    docxFile: '07_Lease_Agreement.docx',
    fields: ['Landlord', 'Tenant', 'Property Address', 'Rent Amount', 'Lease Term'],
  },
  {
    id: 'offer-letter',
    title: 'Offer Letter',
    description: 'Formal employment offer outlining role, compensation, benefits, and start date.',
    category: 'hr',
    iconKey: 'IdentificationCard',
    docxFile: '08_Offer_Letter.docx',
    fields: ['Candidate Name', 'Job Title', 'Department', 'Start Date', 'Salary'],
  },
];

// ─── Category metadata ───

export const CATEGORY_LABELS: Record<BuiltInTemplate['category'], string> = {
  legal: 'Legal',
  financial: 'Financial',
  hr: 'Human Resources',
  property: 'Property',
};

// ─── Custom template persistence (localStorage) ───

const STORAGE_KEY = 'onekit_finance_custom_templates';

export function getCustomTemplates(): CustomTemplate[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function saveCustomTemplate(template: CustomTemplate): void {
  const existing = getCustomTemplates();
  existing.unshift(template);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(existing));
}

export function deleteCustomTemplate(id: string): void {
  const existing = getCustomTemplates().filter(t => t.id !== id);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(existing));
}
