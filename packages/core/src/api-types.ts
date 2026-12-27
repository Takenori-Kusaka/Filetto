// @generated この型は、サーバーが出す OpenAPI の文書(packages/core/openapi.json)から生成したものです。手で編集しません。
// 生成し直す: npm run openapi:types

export interface paths {
    "/api/health": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description サーバーが応答できる */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @enum {string} */
                            status: "ok";
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/files": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get: {
            parameters: {
                query?: {
                    /** @description 原本ディレクトリからの相対パス。省略は原本ディレクトリ */
                    path?: string;
                };
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description ディレクトリの一覧 */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            path: string;
                            entries: components["schemas"]["Entry"][];
                        };
                    };
                };
                /** @description 入力が定義に合わない(invalid-request)、または原本ディレクトリの外を指すパス(outside-root) */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 指されたディレクトリが無い */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        /** @description ファイルをゴミ箱へ移動する。内容は消さない */
        delete: {
            parameters: {
                query: {
                    /** @description 原本ディレクトリからの相対パス(ファイル) */
                    path: string;
                };
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description ゴミ箱へ移動した項目 */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["TrashItem"];
                    };
                };
                /** @description 入力が定義に合わない(invalid-request)、ファイルでない(not-a-file)、または原本ディレクトリの外を指すパス(outside-root) */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 指されたファイルが無い */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description ゴミ箱が設定されていない */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
            };
        };
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/trash/{id}/restore": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description ゴミ箱の項目を、削除前のパスへ戻す。復元先に何かが在れば戻さない */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description 項目の識別子(削除の応答の id) */
                    id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description 戻した項目 */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["TrashItem"];
                    };
                };
                /** @description 指された項目がゴミ箱に無い */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 復元先に同じ名前のファイルまたはディレクトリが在る。error.path は復元先のパス */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Conflict"];
                    };
                };
                /** @description ゴミ箱が設定されていない */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/trash": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description ゴミ箱の項目(削除の古い順)と、完全削除までの残日数。保持期間が無期限の間は、remainingDays と retentionDays は null。読み取りだけで、項目を消さない */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description ゴミ箱の一覧 */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["TrashList"];
                    };
                };
                /** @description ゴミ箱または保持期間が設定されていない */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/files/move": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description ファイルをリネームまたは移動する。同じディレクトリの中ならリネーム、違えば移動として操作履歴へ記録する。変更後のパスに何かが在れば動かさない */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        /** @description 動かすファイル(原本ディレクトリからの相対パス) */
                        from: string;
                        /** @description 変更後のパス(原本ディレクトリからの相対パス) */
                        to: string;
                    };
                };
            };
            responses: {
                /** @description 動かした結果 */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["MoveResult"];
                    };
                };
                /** @description 入力が定義に合わない(invalid-request)、ファイルでない(not-a-file)、または原本ディレクトリの外を指すパス(outside-root) */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 指されたファイルが無い */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 変更後のパスに同じ名前のファイルまたはディレクトリが在る。error.path は変更後のパス */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Conflict"];
                    };
                };
                /** @description リネームと移動が設定されていない */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/history": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description 操作履歴(削除・復元・リネーム・移動)。新しい順。読み取りだけで、記録を消す・書き換える経路は無い */
        get: {
            parameters: {
                query?: {
                    /** @description 返す件数(1 以上 1000 以下の整数。省略は 100) */
                    limit?: string;
                };
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description 操作履歴 */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: components["schemas"]["Operation"][];
                        };
                    };
                };
                /** @description 入力が定義に合わない */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 操作履歴が設定されていない */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/versions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description ファイルの保管済みのバージョンの一覧(保管した順) */
        get: {
            parameters: {
                query: {
                    /** @description 原本ディレクトリからの相対パス(ファイル) */
                    path: string;
                };
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description バージョンの一覧 */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            path: string;
                            versions: components["schemas"]["Version"][];
                        };
                    };
                };
                /** @description 入力が定義に合わない(invalid-request)、または原本ディレクトリの外を指すパス(outside-root) */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description そのファイルに、保管済みのバージョンが無い */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description バージョンの保管領域を使えない */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/versions/{versionId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description バージョンの内容。取り出した内容の SHA-256 を保存時のハッシュと照合し、一致しなければ内容を返さない。読み取りだけで、バージョンを消す・巻き戻す経路は無い */
        get: {
            parameters: {
                query: {
                    /** @description 原本ディレクトリからの相対パス(ファイル) */
                    path: string;
                };
                header?: never;
                path: {
                    /** @description バージョンの識別子(一覧の versionId) */
                    versionId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description バージョンの内容(バイト列) */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/octet-stream": string;
                    };
                };
                /** @description 入力が定義に合わない(invalid-request)、または原本ディレクトリの外を指すパス(outside-root) */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description そのバージョンが無い */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 取り出した内容が、保存時のハッシュと一致しない、または取り出せない(version-corrupted)。内容は返さない */
                500: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description バージョンの保管領域を使えない */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/openapi.json": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description この REST API の OpenAPI の文書 */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            [key: string]: unknown;
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        Entry: {
            name: string;
            path: string;
            /** @enum {string} */
            kind: "file" | "directory";
            size: number;
            modifiedAt: string;
        };
        Error: {
            error: {
                code: string;
                message: string;
            };
        };
        TrashItem: {
            id: string;
            originalPath: string;
            deletedAt: string;
            size: number;
        };
        Conflict: {
            error: {
                code: string;
                message: string;
                path: string;
            };
        };
        TrashList: {
            /** @enum {string} */
            retention: "days" | "unlimited";
            retentionDays: number | null;
            items: (components["schemas"]["TrashItem"] & {
                remainingDays: number | null;
            })[];
        };
        MoveResult: {
            /** @enum {string} */
            kind: "rename" | "move";
            from: string;
            to: string;
        };
        Operation: {
            seq: number;
            at: string;
            /** @enum {string} */
            kind: "delete" | "restore" | "rename" | "move";
            pathBefore: string;
            pathAfter: string | null;
            /** @enum {string} */
            via: "rest" | "mcp";
        };
        Version: {
            versionId: string;
            savedAt: string;
            size: number;
            contentHash: string;
        };
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export type operations = Record<string, never>;
