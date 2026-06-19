// Ambient declarations for the desktop-only IPC bridges that the DOCX-template
// feature (appendix / advanced) calls. In the OneKit desktop build these were
// provided by the Electron preload script. They are declared here so the
// reference source typechecks; the template feature is NOT wired in the
// standalone web build (see 03-technical-implementation-guide.md §10 and
// 04-application-code.md). A web port would back these with a headless PDF
// renderer + a static/Storage fetch for the .docx files.
import type { RenderToPdfResult } from './tools/finance/template-editor/types';

declare global {
  interface Window {
    signTemplates: {
      /** Reads a bundled .docx by filename and returns its bytes. */
      readBuiltin(docxFile: string): Promise<ArrayBuffer>;
      /** Renders field-substituted HTML to a PDF + captures field positions. */
      renderToPdf(html: string, title: string): Promise<RenderToPdfResult>;
    };
  }
}

export {};
