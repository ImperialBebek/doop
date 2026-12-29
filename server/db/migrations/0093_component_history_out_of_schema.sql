-- schema.ts no longer has components.history. The column stays for one more release: the server before this one still
-- names it in every insert, so its component saves would fail without it. Then: ALTER TABLE "components" DROP COLUMN "history";
SELECT 1;
