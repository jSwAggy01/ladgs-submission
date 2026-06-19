// DOCX template editor shared types.

export type FieldType = 'signature' | 'initials' | 'full_name' | 'date_signed' | 'textbox' | 'checkmark';

// Every editor field is sender-fill: data the sender enters in TemplateFill
// before the PDF is rendered (values inline as plain text). Recipient action
// fields (signature, date_signed, etc.) are placed by the sender on
// EnvelopePrepare instead of in the editor — there's no `filledBy` discriminator
// to carry around anymore.
export interface DetectedField {
  id: string;          // unique per span
  name: string;        // human label, e.g. "Effective Date"
  fieldType: FieldType;
}

export interface FieldPosition {
  id: string;          // matches DetectedField.id
  page: number;        // 1-based
  x: number;           // % of page width
  y: number;           // % of page height
  width: number;       // % of page width
  height: number;      // % of page height
}

export interface RenderToPdfResult {
  pdfBytes: Uint8Array;
  fieldPositions: FieldPosition[];
}

// State shape that the template editor hands off to EnvelopeNew via nav state.
// Recipient action fields are placed exclusively on EnvelopePrepare, so the
// editor no longer ships pre-detected fields here.
export interface TemplateEnvelopeState {
  templateTitle: string;
  templateMessage: string;
  templatePdfBytes: Uint8Array;
  templateFileName?: string;
}
