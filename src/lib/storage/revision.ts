/**
 * 画面が持っているアカウントのデータの印（保存のたびに変わる）を、読み直しのときに
 * サーバーへ伝えるヘッダー。印が同じなら、サーバーは全体を返さない。
 */
export const STORAGE_REVISION_HEADER = "x-storage-revision";
