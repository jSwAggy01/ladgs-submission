// ─── useFieldDetection Hook ─────────────────────────────────────────────────────
//
// React hook that manages the auto-detection lifecycle:
// 1. Runs the detection pipeline (AI Vision via IPC proxy, anchor text fallback)
// 2. Converts DetectedField[] → PlacedField[] for the existing UI
// 3. Provides detection status for the UI banner

import { useState, useCallback, useRef } from 'react';
import { runFieldDetection } from './fieldDetectionService';
import type { DetectedField, DetectionResult, DetectionSource } from './types';

// ── PlacedField shape (matches EnvelopePrepare.tsx) ─────────────────────────

interface PlacedField {
  id: string;
  document_id: string;
  recipient_id: string;
  field_type: 'signature' | 'initials' | 'full_name' | 'date_signed' | 'textbox' | 'checkmark';
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  required: boolean;
  confidence?: number;
  detection_source?: DetectionSource;
  near_text?: string;
}

export type DetectionStatus = 'idle' | 'detecting' | 'complete' | 'error' | 'skipped';

export interface UseFieldDetectionReturn {
  detectionStatus: DetectionStatus;
  startDetection: (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    pdfDoc: any,
    documentId: string,
    recipientId: string,
    options?: { documentHash?: string; forceRedetect?: boolean }
  ) => Promise<PlacedField[]>;
  detectionResult: DetectionResult | null;
  detectionError: string | null;
  resetDetection: () => void;
  hasApiKey: boolean;
}

export function useFieldDetection(): UseFieldDetectionReturn {
  const [detectionStatus, setDetectionStatus] = useState<DetectionStatus>('idle');
  const [detectionResult, setDetectionResult] = useState<DetectionResult | null>(null);
  const [detectionError, setDetectionError] = useState<string | null>(null);
  const [hasApiKey] = useState(true);
  const isRunningRef = useRef(false);

  const startDetection = useCallback(
    async (
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pdfDoc: any,
      documentId: string,
      recipientId: string,
      options?: { documentHash?: string; forceRedetect?: boolean }
    ): Promise<PlacedField[]> => {
      if (isRunningRef.current) return [];
      isRunningRef.current = true;

      setDetectionStatus('detecting');
      setDetectionError(null);
      setDetectionResult(null);

      try {
        console.log(
          `[Detection] Starting pipeline — pages: ${pdfDoc.numPages}, forceRedetect: ${!!options?.forceRedetect}`
        );

        const result = await runFieldDetection(pdfDoc, {
          anthropicApiKey: 'proxy',
          documentHash: options?.documentHash,
          forceRedetect: options?.forceRedetect,
        });

        setDetectionResult(result);

        if (result.fields.length === 0) {
          console.log('[Detection] Pipeline returned 0 fields');
          setDetectionStatus('complete');
          isRunningRef.current = false;
          return [];
        }

        // Convert DetectedField[] → PlacedField[]
        const placedFields: PlacedField[] = result.fields.map(
          (detected: DetectedField) => ({
            id: detected.id,
            document_id: documentId,
            recipient_id: recipientId,
            field_type: detected.fieldType,
            page: detected.pageNumber,
            x: detected.x,
            y: detected.y,
            width: detected.width,
            height: detected.height,
            required: true,
            confidence: detected.confidence,
            detection_source: detected.detectionSource,
            near_text: detected.nearText,
          })
        );

        setDetectionStatus('complete');
        isRunningRef.current = false;

        const stageLabel = result.stagesUsed.includes('ai') ? 'AI Vision' : 'Anchor Text';
        console.log(
          `[Detection] ${stageLabel}: Found ${result.fields.length} fields across ` +
            `${result.pagesProcessed} pages in ${result.processingTimeMs}ms ` +
            `(stages: ${result.stagesUsed.join(', ')})`
        );

        return placedFields;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Detection failed';
        console.error('[Detection] Pipeline error:', err);
        setDetectionError(message);
        setDetectionStatus('error');
        isRunningRef.current = false;
        return [];
      }
    },
    []
  );

  const resetDetection = useCallback(() => {
    setDetectionStatus('idle');
    setDetectionResult(null);
    setDetectionError(null);
    isRunningRef.current = false;
  }, []);

  return {
    detectionStatus,
    startDetection,
    detectionResult,
    detectionError,
    resetDetection,
    hasApiKey,
  };
}
