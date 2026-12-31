import {AppContext} from "../../common";

/** Error shape returned by signed-link generation or file download APIs. */
export interface DownloadFailure {
    errorCode?: string
    message?: string
}

/**
 * Translates a download error into plain language with a recovery step, never showing error codes.
 */
export function describeDownloadFailure(what: string, error: DownloadFailure): string {
    if (error?.errorCode === "FILE_OPERATION_TIMED_OUT") {
        return `${what} took too long to prepare and was stopped. For large folders, use the commands on the SSH access page.`
    }
    if (error?.errorCode === "UNAUTHORIZED_ACCESS") {
        return `You do not have access to ${what}. If you need it, ask its owner.`
    }
    if (error?.errorCode === "FILE_NOT_FOUND") {
        return `Couldn't download ${what}. It may have moved; refresh the folder and try again.`
    }
    if (error?.errorCode === "HTTP_ERROR") {
        return `Couldn't download ${what}. Try again in a moment.`
    }
    return `Couldn't download ${what}: ${error?.message ?? "unknown error"}`
}

interface DownloadUrlPayload {
    success?: boolean
    download_url?: string
    error_code?: string
    message?: string
}

/**
 * Requests a signed download URL for an absolute file path and hands it to the browser.
 * Rejects when the server refuses the file or omits the download link.
 */
export async function startBrowserDownload(filePath: string): Promise<void> {
    const fileName = filePath.substring(filePath.lastIndexOf("/") + 1)
    const accessToken = await AppContext.get().auth().getAccessToken()
    const endpoint = `${AppContext.get().client().fileBrowser().getEndpointUrl()}/generate-download-url`
    const response = await fetch(endpoint, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({file: filePath})
    })
    if (!response.ok) {
        const failure: DownloadFailure = {
            errorCode: response.status === 404 ? "FILE_NOT_FOUND" : "HTTP_ERROR",
            message: `the server answered ${response.status}`
        }
        throw failure
    }
    const result = (await response.json()) as DownloadUrlPayload
    if (result.success === false || !result.download_url) {
        const failure: DownloadFailure = {
            errorCode: result.error_code,
            message: result.message
        }
        throw failure
    }
    const link = document.createElement("a")
    link.href = result.download_url
    link.setAttribute("download", fileName)
    link.style.display = "none"
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
}
