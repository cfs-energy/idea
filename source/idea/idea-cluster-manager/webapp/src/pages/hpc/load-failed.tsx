import React from "react";
import {Alert, Button} from "../../ui";

/** The server's answer for a record that does not exist: no retry brings it back. */
export const isNotFound = (error: any): boolean => /NOT_FOUND$/.test(String(error?.errorCode ?? ''))

/** What an edit page shows when the record it edits could not be read, in place of a blank page.
 * A missing record (no name in the link, or none by that name) gets the way back and no retry. */
export function LoadFailed({what, message, missing, onRetry, onBack, backLabel}: {
    what: string
    message?: string
    missing?: string
    onRetry: () => void
    onBack: () => void
    backLabel: string
}) {
    if (missing) {
        return <Alert type="warning" header={missing} action={<Button onClick={onBack}>{backLabel}</Button>}/>
    }
    return <Alert type="error" header={`The ${what} could not be loaded`}
                  action={<Button onClick={onRetry}>Try again</Button>}>
        {message || 'The request failed.'} <Button variant="inline-link" onClick={onBack}>{backLabel}</Button>
    </Alert>
}
