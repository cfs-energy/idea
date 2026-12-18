import React from 'react';
import {Button, toast} from '../../ui';

/** Pages load fresh on a reload, so an open tab only needs telling. */
export function notifyPortalUpdate() {
    toast.info(<span>A new version of the portal is available. <Button variant="inline-link" onClick={() => window.location.reload()}>Reload</Button></span>, {
        autoClose: false,
        toastId: 'portal-update'
    });
}
