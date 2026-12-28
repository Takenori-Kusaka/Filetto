# 字形のデータ

- `extra.json`: 一般の変換(opencc-js の簡体字 → 繁体字 → 日本の新字体)に足す、1 文字 → 1 文字の対応。左の文字は、CP932 に無い漢字に限る
- `confusables.txt`: 見た目の紛らわしい文字の一覧。Unicode の公式のデータ(UTS #39、版 18.0.0)を <https://www.unicode.org/Public/security/latest/confusables.txt> から 2026-12-28 に取得し、変更せずに置いた。Copyright © Unicode, Inc. 利用の条件: <https://www.unicode.org/license.txt>
