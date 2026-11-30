/**
 * Turns a failed create/respond request into a message that tells the user what to do.
 *
 * Why: the forms used to show one generic "please try again" for every failure. When event
 * creation broke because of a missing D1 migration, retrying could never help, and users had
 * no way to tell that apart from a flaky connection.
 */

/** Thrown when the server answered with a non-2xx status. */
export class SubmitHttpError extends Error {
    constructor(readonly status: number) {
        super(`Request failed with status ${status}`);
        this.name = "SubmitHttpError";
    }
}

export type SubmitAction = "create" | "respond";

const MESSAGES = {
    network: "サーバーに接続できませんでした。通信環境をご確認のうえ、もう一度お試しください。",
    invalid: "送信内容を受け付けられませんでした。入力内容をご確認のうえ、もう一度お試しください。解消しない場合はページの再読み込みをお試しください。",
    eventNotFound: "対象のイベントが見つかりませんでした。主催者によって削除された可能性があります。主催者に最新のリンクをご確認ください。",
    rateLimited: "短時間に多くのリクエストが送信されました。少し時間をおいてから再度お試しください。",
    maintenance: "現在メンテナンス中です。しばらく時間をおいてから再度お試しください。",
    server: "サーバーで問題が発生しました。しばらく時間をおいてから再度お試しください。解消しない場合は主催者または管理者にお問い合わせください。",
    unknown: "予期しないエラーが発生しました。ページを再読み込みしてから、もう一度お試しください。",
} as const;

export function submitErrorMessage(error: unknown, action: SubmitAction): string {
    // fetch rejects with TypeError only when no response arrived (offline, DNS, connection reset).
    if (error instanceof TypeError) return MESSAGES.network;
    if (!(error instanceof SubmitHttpError)) return MESSAGES.unknown;
    const { status } = error;
    if (status === 404 && action === "respond") return MESSAGES.eventNotFound;
    if (status === 429) return MESSAGES.rateLimited;
    if (status === 503) return MESSAGES.maintenance;
    if (status >= 500) return MESSAGES.server;
    if (status >= 400) return MESSAGES.invalid;
    return MESSAGES.unknown;
}
