/** 検索と取得を、行うたびに記録する Documents(F-003 基準 40・58)。記録に失敗しても、応答は返す */
import type { DocumentUse, DocumentUses, OperationVia } from '../history/index.js';
import type { Documents } from './documents.js';

export function recordUses(documents: Documents, options: { readonly uses: DocumentUses; readonly via: OperationVia; readonly onError: (error: unknown) => void }): Documents {
  const record = (kind: DocumentUse, ids: readonly string[]): void => {
    try {
      options.uses.record(kind, options.via, ids);
    } catch (error) {
      options.onError(error);
    }
  };

  return Object.freeze({
    async search(...input: Parameters<Documents['search']>) {
      const result = await documents.search(...input);
      record(
        'search',
        result.hits.flatMap((hit) => hit.files.map((file) => file.id)),
      );
      return result;
    },
    async readText(...input: Parameters<Documents['readText']>) {
      const text = await documents.readText(...input);
      record('text', [text.id]);
      return text;
    },
    async readContent(...input: Parameters<Documents['readContent']>) {
      const content = await documents.readContent(...input);
      if (input[1]?.purpose === 'preview') return content;
      return {
        ...content,
        async open() {
          const stream = await content.open();
          record('content', [content.id]);
          return stream;
        },
      };
    },
    async view(id: string) {
      await documents.view(id);
      record('view', [id]);
    },
  });
}
