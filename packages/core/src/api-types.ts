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
                    /** @description 応答に足す項目。'readiness' で、ファイルごとの readiness を返す */
                    include?: "readiness";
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
                /** @description 入力が定義に合わない(invalid-request)、ファイルでない(not-a-file)、使えない名前(invalid-name)、または原本ディレクトリの外を指すパス(outside-root) */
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
    "/api/folders/move": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description フォルダーを、中の項目ごとリネームまたは移動する。中のファイルの識別子とバージョンは引き継ぐ。変更後のパスに何かが在れば動かさない */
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
                        /** @description 動かすフォルダー(原本ディレクトリからの相対パス) */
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
                /** @description 入力が定義に合わない(invalid-request)、フォルダーでない(not-a-directory)、自分自身かその中へ動かす(into-itself)、使えない名前(invalid-name)、または原本ディレクトリの外を指すパス(outside-root) */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 指されたフォルダーが無い */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 変更後のパスに同じ名前のファイルまたはフォルダーが在る。error.path は変更後のパス */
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
    "/api/folders": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description 空のフォルダーを作る。途中のフォルダーが無ければ、それも作る */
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
                        /** @description 作るフォルダー(原本ディレクトリからの相対パス) */
                        path: string;
                    };
                };
            };
            responses: {
                /** @description 作ったフォルダー */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["CreatedFolder"];
                    };
                };
                /** @description 入力が定義に合わない(invalid-request)、使えない名前(invalid-name)、または原本ディレクトリの外を指すパス(outside-root) */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 見せる範囲の外を指すパス */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 先のパスに同じ名前のファイルまたはフォルダーが在る。error.path は先のパス */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Conflict"];
                    };
                };
                /** @description フォルダーの作成・アップロード・コピーが設定されていない */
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
        /** @description フォルダーを、中の項目ごと 1 つの項目としてゴミ箱へ移動する。内容は消さない */
        delete: {
            parameters: {
                query: {
                    /** @description 原本ディレクトリからの相対パス(フォルダー) */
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
                /** @description 入力が定義に合わない(invalid-request)、フォルダーでない(not-a-directory)、または原本ディレクトリの外を指すパス(outside-root) */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 指されたフォルダーが無い */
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
    "/api/files/content": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description 本文の内容でファイルを置く。受け取り終えるまで、一覧には現れない。先のパスに何かが在れば置かない */
        post: {
            parameters: {
                query: {
                    /** @description 置くパス(原本ディレクトリからの相対パス) */
                    path: string;
                };
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/octet-stream": string;
                };
            };
            responses: {
                /** @description 置いたファイル */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["UploadedFile"];
                    };
                };
                /** @description 入力が定義に合わない(invalid-request)、使えない名前(invalid-name)、または原本ディレクトリの外を指すパス(outside-root) */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 見せる範囲の外を指すパス */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 先のパスに同じ名前のファイルまたはフォルダーが在る。error.path は先のパス */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Conflict"];
                    };
                };
                /** @description 1 つのファイルの上限を超える(too-large) */
                413: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description フォルダーの作成・アップロード・コピーが設定されていない */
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
    "/api/files/copy": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description ファイルまたはフォルダー(中の項目ごと)をコピーする。シンボリックリンクは写さない。先のパスに何かが在ればコピーしない */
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
                        /** @description 元(原本ディレクトリからの相対パス) */
                        from: string;
                        /** @description 先(原本ディレクトリからの相対パス) */
                        to: string;
                    };
                };
            };
            responses: {
                /** @description コピーした結果 */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["CopyResult"];
                    };
                };
                /** @description 入力が定義に合わない(invalid-request)、使えない名前(invalid-name)、フォルダーを自分自身かその中へコピーする(into-itself)、または原本ディレクトリの外を指すパス(outside-root) */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 元が無い */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 先のパスに同じ名前のファイルまたはフォルダーが在る。error.path は先のパス */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Conflict"];
                    };
                };
                /** @description フォルダーの作成・アップロード・コピーが設定されていない */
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
        /** @description 操作履歴(削除・復元・リネーム・移動・フォルダーの作成・アップロード・コピー)。新しい順。読み取りだけで、記録を消す・書き換える経路は無い */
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
    "/api/search": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get: {
            parameters: {
                query: {
                    /** @description 検索語。空白だけは不可。1000 字まで */
                    q: string;
                    /** @description 候補の件数(1〜100)。省略は 10 */
                    limit?: string;
                    /** @description 応答に足す項目。'match' で、候補ごとの match と、全体の weak を返す */
                    include?: "match";
                };
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description 候補(点の高い順)と、まだ検索できないファイル */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["SearchResult"];
                    };
                };
                /** @description 検索語または件数が範囲の外 */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 文書の取り込みと検索を使えない */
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
    "/api/readiness": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description 検索の準備の様子。検索をせずに、準備中と失敗の件数だけを知るためのもの */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description 値の意味は、検索の応答の同じ名前の項目と同じ */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Readiness"];
                    };
                };
                /** @description 文書の取り込みと検索を使えない */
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
    "/api/documents/{id}/text": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description 抽出テキスト。字数は Unicode のコードポイントで数える。1 回に返せる字数を超えるときは本文を返さず、全体の字数を知らせる */
        get: {
            parameters: {
                query?: {
                    /** @description 始まりの字(0 始まり)。省略は 0 */
                    start?: string;
                    /** @description 字数(1 以上)。省略は最後まで */
                    length?: string;
                    /** @description 検索の応答の revision。渡すと、内容が変わっていたときに 409(changed)を返す */
                    revision?: string;
                };
                header?: never;
                path: {
                    /** @description ファイルの安定 ID(検索の応答の files の id) */
                    id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description 抽出テキスト */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["DocumentText"];
                    };
                };
                /** @description 範囲の指定が定義に合わない */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description そのファイルが無い(ゴミ箱に在るものも) */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description まだ読み取っていない(not-ready)、抽出テキストが無い(no-text。error.reason に理由)、または内容が変わった(changed) */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 1 回に返せる字数を超える(text-too-large)。error.totalCharacters に全体の字数 */
                413: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 文書の取り込みと検索を使えない */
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
    "/api/documents/{id}/content": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description 原本の内容。開かずに保存する形で返す(置かれた HTML を、この画面と同じ出どころの文書として動かさないため) */
        get: {
            parameters: {
                query?: {
                    /** @description 検索の応答の revision。渡すと、内容が変わっていたときに 409(changed)を返す */
                    revision?: string;
                };
                header?: never;
                path: {
                    /** @description ファイルの安定 ID(検索の応答の files の id) */
                    id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description 原本の内容(バイト列) */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/octet-stream": string;
                    };
                };
                /** @description そのファイルが無い(ゴミ箱に在るものも) */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 内容が変わった(changed) */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 文書の取り込みと検索を使えない */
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
    "/api/documents/{id}/pdf": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Word・Excel・PowerPoint の文書を PDF に変換したもの */
        get: {
            parameters: {
                query?: {
                    /** @description 検索の応答の revision。渡すと、内容が変わっていたときに 409(changed)を返す */
                    revision?: string;
                };
                header?: never;
                path: {
                    /** @description ファイルの安定 ID(検索の応答の files の id) */
                    id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description 表示用の内容(バイト列) */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/pdf": string;
                    };
                };
                /** @description そのファイルが無い(ゴミ箱に在るものも) */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 内容が変わった(changed)、または作れない(no-preview。error.reason に unsupported・unavailable・failed・timeout のどれか) */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 文書の取り込みと検索を使えない */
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
    "/api/documents/{id}/thumbnail": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description PDF と Office 文書の 1 ページ目、または画像を、長辺 256 画素までに縮めたもの */
        get: {
            parameters: {
                query?: {
                    /** @description 検索の応答の revision。渡すと、内容が変わっていたときに 409(changed)を返す */
                    revision?: string;
                };
                header?: never;
                path: {
                    /** @description ファイルの安定 ID(検索の応答の files の id) */
                    id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description 表示用の内容(バイト列) */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "image/png": string;
                    };
                };
                /** @description そのファイルが無い(ゴミ箱に在るものも) */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 内容が変わった(changed)、または作れない(no-preview。error.reason に unsupported・unavailable・failed・timeout のどれか) */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 文書の取り込みと検索を使えない */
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
    "/api/documents/{id}/views": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description 画面が該当箇所を表示したことを記録する。時刻と安定 ID だけを手元の台帳に残す */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description ファイルの安定 ID(検索の応答の files の id) */
                    id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description 記録した */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description そのファイルが無い(ゴミ箱に在るものも) */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Error"];
                    };
                };
                /** @description 文書の取り込みと検索を使えない */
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
            /** @description 文書の ID(検索の応答と同じ)。ファイルだけが持つ */
            id?: string;
            name: string;
            path: string;
            /** @enum {string} */
            kind: "file" | "directory";
            size: number;
            modifiedAt: string;
            /**
             * @description 検索できるか。include=readiness のときだけ、ファイルが持つ。pending は、処理待ちか、まだ走査していない
             * @enum {string}
             */
            readiness?: "ready" | "pending" | "failed";
            /** @description readiness が failed のときだけ。失敗の種別。'unsupported' は対象外の形式 */
            readinessReason?: string;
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
            /**
             * @description フォルダーの項目だけが持つ
             * @enum {string}
             */
            kind?: "directory";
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
        CreatedFolder: {
            path: string;
        };
        UploadedFile: {
            path: string;
            size: number;
            sha256: string;
        };
        CopyResult: {
            /** @enum {string} */
            kind: "file" | "directory";
            from: string;
            to: string;
        };
        Operation: {
            seq: number;
            at: string;
            /** @enum {string} */
            kind: "delete" | "restore" | "rename" | "move" | "create-folder" | "upload" | "copy";
            pathBefore: string;
            pathAfter: string | null;
            /** @enum {string} */
            via: "rest" | "mcp";
        };
        SearchResult: {
            /**
             * @description text-only は、埋め込みを使えず全文検索だけで返したとき
             * @enum {string}
             */
            mode: "hybrid" | "text-only";
            /** @description 起動してから最初の走査が済んでいない。在る文書が、候補にも未処理にも出ないことが在る */
            preparing: boolean;
            /** @description 未処理のファイルの数 */
            pending: number;
            /** @description 抽出に失敗したファイルの数 */
            failed: number;
            unprocessed: {
                path: string;
                /** @description 'pending' は処理待ち。ほかは失敗の種別 */
                reason: string;
            }[];
            /** @description include=match のときだけ。検索語の言葉をすべて含む箇所が無く、意味もあまり近くない */
            weak?: boolean;
            hits: components["schemas"]["SearchHit"][];
        };
        SearchHit: {
            text: string;
            score: number;
            /** @description 内容の版。内容が変わると変わる。ファイルの識別子ではない */
            revision: string;
            files: components["schemas"]["DocumentFile"][];
            location: components["schemas"]["Location"];
            /**
             * @description include=match のときだけ。words は検索語の言葉をすべて含む。meaning は意味が近いか、言葉の一部だけを含む
             * @enum {string}
             */
            match?: "words" | "meaning";
            notes: components["schemas"]["Note"][];
        };
        DocumentFile: {
            id: string;
            name: string;
            path: string;
        };
        Location: {
            /** @enum {string} */
            status: "known";
            /** @description 最初の位置の、人に見せる名前 */
            label: string;
            /** @description 原本内の位置。kind ごとに欄が違う(page-box: page, box / image-quad: points / sheet-cell: sheet, row, columns / slide: slide / ordinal: index) */
            positions: ({
                kind: string;
            } & {
                [key: string]: string | number | number[];
            })[];
            /** @description 本文(/api/documents/{id}/text)の上の範囲 */
            range: {
                start: number;
                length: number;
            };
        } | {
            /** @enum {string} */
            status: "unknown";
        };
        Note: {
            /** @enum {string} */
            code: "unreadable" | "glyph-remaining";
            message: string;
            location: components["schemas"]["Location"];
        };
        Readiness: {
            preparing: boolean;
            pending: number;
            failed: number;
        };
        DocumentText: {
            id: string;
            name: string;
            path: string;
            revision: string;
            /**
             * @description unreadable は、読み取れなかった文字が在るとき
             * @enum {string}
             */
            status: "ok" | "unreadable";
            totalCharacters: number;
            start: number;
            text: string;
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
