
import type { DetectedField, PageDimensions } from './types';



interface PctLine {
  isHoriz: boolean;
  isVert: boolean;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  pos: number; // For horiz, this is Y. For vert, this is X.
}

async function extractLinesFromCanvas(page: any, dimensions: PageDimensions): Promise<PctLine[]> {
  const scale = 2.0; 
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return [];

  await page.render({ canvasContext: ctx as never, viewport }).promise;

  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = imgData.data;
  const width = canvas.width;
  const height = canvas.height;

  const isDark = (x: number, y: number) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return false;
    const i = (y * width + x) * 4;
    if (data[i + 3] < 50) return false;
    const brightness = (data[i] + data[i + 1] + data[i + 2]) / 3;
    return brightness < 200; 
  };

  // Dilation functions to absorb slants up to +/- 2 pixels
  const isDarkH = (x: number, y: number) => {
    for (let dy = -2; dy <= 2; dy++) {
      if (y + dy >= 0 && y + dy < height && isDark(x, y + dy)) return true;
    }
    return false;
  };

  const isDarkV = (x: number, y: number) => {
    for (let dx = -2; dx <= 2; dx++) {
      if (x + dx >= 0 && x + dx < width && isDark(x + dx, y)) return true;
    }
    return false;
  };

  const MIN_HORIZ_LEN = 120 * scale; // Requires 240px run! Text never hits this.
  const MIN_VERT_LEN = 12 * scale;   // 24px vertical run (allows short table borders)
  const MAX_HORIZ_GAP = Math.floor(1.5 * scale); // 3px gap
  const MAX_VERT_GAP = Math.floor(3 * scale); // 6px gap (allows anti-aliased table borders to bridge)

  const horizPixels = new Uint8Array(width * height);
  const vertPixels = new Uint8Array(width * height);

  // 1. Run-Length Filter (Destroys all text, preserves only geometric lines)
  for (let y = 0; y < height; y++) {
    let runStart = -1;
    let darkCount = 0;
    let gap = 0;
    for (let x = 0; x < width; x++) {
      if (isDarkH(x, y)) {
        if (runStart === -1) runStart = x;
        darkCount += gap + 1;
        gap = 0;
      } else {
        if (runStart !== -1) {
          gap++;
          if (gap > MAX_HORIZ_GAP) {
            if (darkCount >= MIN_HORIZ_LEN) {
              for (let i = runStart; i <= x - gap; i++) horizPixels[y * width + i] = 1;
            }
            runStart = -1; darkCount = 0; gap = 0;
          }
        }
      }
    }
    if (runStart !== -1 && darkCount >= MIN_HORIZ_LEN) {
      for (let i = runStart; i < width; i++) horizPixels[y * width + i] = 1;
    }
  }

  for (let x = 0; x < width; x++) {
    let runStart = -1;
    let darkCount = 0;
    let gap = 0;
    for (let y = 0; y < height; y++) {
      if (isDarkV(x, y)) {
        if (runStart === -1) runStart = y;
        darkCount += gap + 1;
        gap = 0;
      } else {
        if (runStart !== -1) {
          gap++;
          if (gap > MAX_VERT_GAP) {
            if (darkCount >= MIN_VERT_LEN) {
              for (let i = runStart; i <= y - gap; i++) vertPixels[i * width + x] = 1;
            }
            runStart = -1; darkCount = 0; gap = 0;
          }
        }
      }
    }
    if (runStart !== -1 && darkCount >= MIN_VERT_LEN) {
      for (let i = runStart; i < height; i++) vertPixels[i * width + x] = 1;
    }
  }

  // 2. Projection Profiles (Mathematically bound the lines and merge micro-peaks)
  const rawLines: PctLine[] = [];

  const rowSums = new Int32Array(height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rowSums[y] += horizPixels[y * width + x];
  }
  const smoothedRows = new Int32Array(height);
  for (let y = 1; y < height - 1; y++) {
    smoothedRows[y] = Math.max(rowSums[y-1], rowSums[y], rowSums[y+1]);
  }

  const MIN_HORIZ_SUM = 150 * scale; 
  const MIN_VERT_SUM = 15 * scale;

  // Horizontal Lines
  let inPeakH = false;
  let peakStartY = 0;
  for (let y = 0; y < height; y++) {
    if (smoothedRows[y] >= MIN_HORIZ_SUM) {
      if (!inPeakH) { inPeakH = true; peakStartY = y; }
    } else {
      if (inPeakH) {
        inPeakH = false;
        const peakEndY = y - 1;
        const peakY = (peakStartY + peakEndY) / 2;
        
        // Segment Extraction to avoid hallucinating lines across massive gaps
        let segStartX = -1;
        let gap = 0;
        const PEAK_GAP_TOL = 15 * scale; // 30px gap allowed inside a logical line
        
        for (let px = 0; px < width; px++) {
          let hasDark = false;
          for (let py = peakStartY; py <= peakEndY; py++) {
            if (horizPixels[py * width + px]) { hasDark = true; break; }
          }
          if (hasDark) {
            if (segStartX === -1) segStartX = px;
            gap = 0;
          } else {
            if (segStartX !== -1) {
              gap++;
              if (gap > PEAK_GAP_TOL) {
                const segEndX = px - gap;
                if (segEndX - segStartX >= MIN_HORIZ_SUM / 2) {
                  rawLines.push({
                    isHoriz: true, isVert: false,
                    x1: (segStartX / width) * 100, x2: (segEndX / width) * 100,
                    y1: (peakY / height) * 100, y2: (peakY / height) * 100, pos: (peakY / height) * 100
                  });
                }
                segStartX = -1;
                gap = 0;
              }
            }
          }
        }
        if (segStartX !== -1) {
          const segEndX = width - 1 - gap;
          if (segEndX - segStartX >= MIN_HORIZ_SUM / 2) {
            rawLines.push({
              isHoriz: true, isVert: false,
              x1: (segStartX / width) * 100, x2: (segEndX / width) * 100,
              y1: (peakY / height) * 100, y2: (peakY / height) * 100, pos: (peakY / height) * 100
            });
          }
        }
      }
    }
  }

  const colSums = new Int32Array(width);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) colSums[x] += vertPixels[y * width + x];
  }
  const smoothedCols = new Int32Array(width);
  for (let x = 1; x < width - 1; x++) {
    smoothedCols[x] = Math.max(colSums[x-1], colSums[x], colSums[x+1]);
  }

  let inPeakV = false;
  let peakStartX = 0;
  for (let x = 0; x < width; x++) {
    if (smoothedCols[x] >= MIN_VERT_SUM) {
      if (!inPeakV) { inPeakV = true; peakStartX = x; }
    } else {
      if (inPeakV) {
        inPeakV = false;
        const peakEndX = x - 1;
        const peakX = (peakStartX + peakEndX) / 2;
        
        let segStartY = -1;
        let gap = 0;
        const PEAK_GAP_TOL = 15 * scale;
        
        for (let py = 0; py < height; py++) {
          let hasDark = false;
          for (let px = peakStartX; px <= peakEndX; px++) {
            if (vertPixels[py * width + px]) { hasDark = true; break; }
          }
          if (hasDark) {
            if (segStartY === -1) segStartY = py;
            gap = 0;
          } else {
            if (segStartY !== -1) {
              gap++;
              if (gap > PEAK_GAP_TOL) {
                const segEndY = py - gap;
                if (segEndY - segStartY >= MIN_VERT_SUM / 2) {
                  rawLines.push({
                    isHoriz: false, isVert: true,
                    x1: (peakX / width) * 100, x2: (peakX / width) * 100,
                    y1: (segStartY / height) * 100, y2: (segEndY / height) * 100, pos: (peakX / width) * 100
                  });
                }
                segStartY = -1;
                gap = 0;
              }
            }
          }
        }
        if (segStartY !== -1) {
          const segEndY = height - 1 - gap;
          if (segEndY - segStartY >= MIN_VERT_SUM / 2) {
            rawLines.push({
              isHoriz: false, isVert: true,
              x1: (peakX / width) * 100, x2: (peakX / width) * 100,
              y1: (segStartY / height) * 100, y2: (segEndY / height) * 100, pos: (peakX / width) * 100
            });
          }
        }
      }
    }
  }

  // 3. Final Redundancy Merge
  const MERGE_THRESHOLD_PCT = 0.8;
  const horizLines = rawLines.filter(l => l.isHoriz).sort((a, b) => a.pos - b.pos);
  const vertLines = rawLines.filter(l => l.isVert).sort((a, b) => a.pos - b.pos);

  const mergedHoriz: PctLine[] = [];
  for (const l of horizLines) {
    const last = mergedHoriz[mergedHoriz.length - 1];
    if (last && (l.pos - last.pos) < MERGE_THRESHOLD_PCT) {
      last.x1 = Math.min(last.x1, l.x1);
      last.x2 = Math.max(last.x2, l.x2);
      last.pos = (last.pos + l.pos) / 2;
    } else {
      mergedHoriz.push({ ...l });
    }
  }

  const mergedVert: PctLine[] = [];
  for (const l of vertLines) {
    const last = mergedVert[mergedVert.length - 1];
    if (last && (l.pos - last.pos) < MERGE_THRESHOLD_PCT) {
      // Prevent Redundancy Merge from hallucinating phantom lines across massive vertical gaps
      const verticalGap = Math.max(0, Math.max(last.y1, l.y1) - Math.min(last.y2, l.y2));
      if (verticalGap < 2.0) { // Only merge if they vertically overlap or are very close (2% page height)
        last.y1 = Math.min(last.y1, l.y1);
        last.y2 = Math.max(last.y2, l.y2);
        last.pos = (last.pos + l.pos) / 2;
        continue;
      }
    }
    mergedVert.push({ ...l });
  }

  return [...mergedHoriz, ...mergedVert];
}

/**
 * Snaps detected fields to the nearest geometric cell boundaries.
 */
export async function snapToGeometry(
  fields: DetectedField[],
  page: any,
  dimensions: PageDimensions
): Promise<DetectedField[]> {
  try {
    const lines = await extractLinesFromCanvas(page, dimensions);
    if (lines.length === 0) {
      console.log('[GeometricSnapper] No geometric lines found, skipping snap.');
      return fields;
    }

    const horizLines = lines.filter(l => l.isHoriz);
    const vertLines = lines.filter(l => l.isVert);

    console.log(`[GeometricSnapper] Found ${horizLines.length} horizontal, ${vertLines.length} vertical lines.`);

    const PAD_X = 0.5; // inner padding percentage
    const PAD_Y = 0.5;
    const MAX_SEARCH_DIST_X = 50.0; // Restrict search to 50% horizontally to allow snapping in wide columns
    const MAX_SEARCH_DIST_Y = 15.0; // Restrict search to 15% vertically to allow snapping to tall cells
    const MAX_CELL_HEIGHT = 12.0; // 12% of page. Prevents snapping across massive table gaps.

    return fields.map((field, idx) => {
      // The AI often draws bounding boxes that are far too tall, pushing the geometric center
      // (fMidY) outside the cell entirely. We use the top quartile as the anchor, since the 
      // AI's top placement (y) is highly accurate to the text/cell start.
      const anchorX = field.x + field.width / 2;
      const anchorY = field.y + (field.height * 0.25);

      // Find Left Line (with a 1.0% vertical tolerance in case the anchor misses the segment by a hair)
      let leftLine: PctLine | null = null;
      let leftDist = MAX_SEARCH_DIST_X;
      for (const l of vertLines) {
        if (l.y1 - 1.0 <= anchorY && l.y2 + 1.0 >= anchorY && l.pos < anchorX) {
          const dist = anchorX - l.pos;
          if (dist < leftDist) {
            leftDist = dist;
            leftLine = l;
          }
        }
      }

      // Find Right Line
      let rightLine: PctLine | null = null;
      let rightDist = MAX_SEARCH_DIST_X;
      for (const l of vertLines) {
        if (l.y1 - 1.0 <= anchorY && l.y2 + 1.0 >= anchorY && l.pos > anchorX) {
          const dist = l.pos - anchorX;
          if (dist < rightDist) {
            rightDist = dist;
            rightLine = l;
          }
        }
      }

      // Find Top Line
      let topLine: PctLine | null = null;
      let topDist = MAX_SEARCH_DIST_Y;
      for (const l of horizLines) {
        if (l.x1 <= anchorX && l.x2 >= anchorX && l.pos < anchorY) {
          const dist = anchorY - l.pos;
          if (dist < topDist) {
            topDist = dist;
            topLine = l;
          }
        }
      }

      // Find Bottom Line
      let botLine: PctLine | null = null;
      let botDist = MAX_SEARCH_DIST_Y;
      for (const l of horizLines) {
        if (l.x1 <= anchorX && l.x2 >= anchorX && l.pos > anchorY) {
          const dist = l.pos - anchorY;
          if (dist < botDist) {
            botDist = dist;
            botLine = l;
          }
        }
      }

      let newX = field.x;
      let newY = field.y;
      let newW = field.width;
      let newH = field.height;
      let snappedX = false;
      let snappedY = false;

      const performSnap = (tLine: PctLine, bLine: PctLine, lLine: PctLine | null, rLine: PctLine | null) => {
        newY = tLine.pos + PAD_Y;
        newH = (bLine.pos - tLine.pos) - (PAD_Y * 2);
        snappedY = true;
        if (lLine && rLine && rLine.pos > lLine.pos) {
          newX = lLine.pos + PAD_X;
          newW = (rLine.pos - lLine.pos) - (PAD_X * 2);
          snappedX = true;
        } else if (lLine) {
          newX = lLine.pos + PAD_X;
          snappedX = true;
        } else if (rLine) {
          newX = rLine.pos - newW - PAD_X;
          snappedX = true;
        }
      };

      const gapHeight = (topLine && botLine) ? (botLine.pos - topLine.pos) : 999;
      let teleported = false;
      const isValidCell = (gapHeight <= MAX_CELL_HEIGHT) && leftLine && rightLine;

      // Gravity Teleportation: If the field is floating outside a valid cell, try to pull it into the structured table above or below
      if (!isValidCell) {
        // Try pulling UP into the table above
        if (topLine && (anchorY - topLine.pos) < 5.0) { // Only teleport if we are physically close to the table
          const vAnchorY = topLine.pos - 0.5; // Jump just 0.5% above the bottom border to stay inside short cells
          let vTopLine: PctLine | null = null;
          let vTopDist = MAX_SEARCH_DIST_Y;
          for (const l of horizLines) {
            if (l.x1 <= anchorX && l.x2 >= anchorX && l.pos < vAnchorY) {
              const dist = vAnchorY - l.pos;
              if (dist < vTopDist) { vTopDist = dist; vTopLine = l; }
            }
          }
          if (vTopLine && (topLine.pos - vTopLine.pos) <= MAX_CELL_HEIGHT) {
            // Found a valid cell above! Find its columns.
            let vLeftLine: PctLine | null = null;
            let vLeftDist = MAX_SEARCH_DIST_X;
            for (const l of vertLines) {
              if (l.y1 - 1.0 <= vAnchorY && l.y2 + 1.0 >= vAnchorY && l.pos < anchorX) {
                const dist = anchorX - l.pos;
                if (dist < vLeftDist) { vLeftDist = dist; vLeftLine = l; }
              }
            }
            let vRightLine: PctLine | null = null;
            let vRightDist = MAX_SEARCH_DIST_X;
            for (const l of vertLines) {
              if (l.y1 - 1.0 <= vAnchorY && l.y2 + 1.0 >= vAnchorY && l.pos > anchorX) {
                const dist = l.pos - anchorX;
                if (dist < vRightDist) { vRightDist = dist; vRightLine = l; }
              }
            }
            // Only teleport if the virtual cell has clear columns!
            if (vLeftLine && vRightLine) {
              performSnap(vTopLine, topLine, vLeftLine, vRightLine);
              teleported = true;
            }
          }
        }

        // Try pulling DOWN into the table below
        if (!teleported && botLine && (botLine.pos - anchorY) < 5.0) {
          const vAnchorY = botLine.pos + 0.5;
          let vBotLine: PctLine | null = null;
          let vBotDist = MAX_SEARCH_DIST_Y;
          for (const l of horizLines) {
            if (l.x1 <= anchorX && l.x2 >= anchorX && l.pos > vAnchorY) {
              const dist = l.pos - vAnchorY;
              if (dist < vBotDist) { vBotDist = dist; vBotLine = l; }
            }
          }
          if (vBotLine && (vBotLine.pos - botLine.pos) <= MAX_CELL_HEIGHT) {
            let vLeftLine: PctLine | null = null;
            let vLeftDist = MAX_SEARCH_DIST_X;
            for (const l of vertLines) {
              if (l.y1 - 1.0 <= vAnchorY && l.y2 + 1.0 >= vAnchorY && l.pos < anchorX) {
                const dist = anchorX - l.pos;
                if (dist < vLeftDist) { vLeftDist = dist; vLeftLine = l; }
              }
            }
            let vRightLine: PctLine | null = null;
            let vRightDist = MAX_SEARCH_DIST_X;
            for (const l of vertLines) {
              if (l.y1 - 1.0 <= vAnchorY && l.y2 + 1.0 >= vAnchorY && l.pos > anchorX) {
                const dist = l.pos - anchorX;
                if (dist < vRightDist) { vRightDist = dist; vRightLine = l; }
              }
            }
            if (vLeftLine && vRightLine) {
              performSnap(botLine, vBotLine, vLeftLine, vRightLine);
              teleported = true;
            }
          }
        }
      }

      // If no teleportation happened, and we are inside a normal cell, snap normally.
      if (!teleported) {
        if (isValidCell && topLine && botLine) {
          performSnap(topLine, botLine, leftLine, rightLine);
        } else {
          // Normal fallback for partial bounds without vertical stretching
          if (leftLine && rightLine && rightLine.pos > leftLine.pos) {
            newX = leftLine.pos + PAD_X;
            newW = (rightLine.pos - leftLine.pos) - (PAD_X * 2);
            snappedX = true;
          } else if (leftLine) {
            newX = leftLine.pos + PAD_X;
            snappedX = true;
          } else if (rightLine) {
            newX = rightLine.pos - newW - PAD_X;
            snappedX = true;
          }

          if (botLine && !topLine && !leftLine && !rightLine) {
            newY = botLine.pos - field.height;
            newH = field.height;
            snappedY = true;
          } else if (botLine) {
            newY = botLine.pos - newH - PAD_Y;
            snappedY = true;
          } else if (topLine) {
            newY = topLine.pos + PAD_Y;
            snappedY = true;
          }
        }
      }

      if (snappedX || snappedY) {
        console.log(`[GeometricSnapper] Field ${idx} (${field.fieldType}) snapped to lines.`);
        return {
          ...field,
          x: newX,
          y: newY,
          width: Math.max(1, newW),
          height: Math.max(1, newH)
        };
      }

      return field;
    });

  } catch (err) {
    console.warn('[GeometricSnapper] Failed to extract or snap geometry:', err);
    return fields;
  }
}
