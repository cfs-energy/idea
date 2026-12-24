import React, {useLayoutEffect} from "react";
import {AlertProps, Box, EmptyState} from "../../ui"
import Utils from '../../common/utils';

/** A message shown in place of a page: outside the page layout, so it clears the startup spinner itself.
 * The same shape as every empty, error and not-found state: the page's h1, one line, the way out. */
export default function PortalMessage({type, header, action, children}: {type: AlertProps.Type; header: string; action?: React.ReactNode; children: React.ReactNode}) {
    // in the commit itself, so the spinner is gone by the time the message can be seen
    useLayoutEffect(() => Utils.hideLoadingAnimation(), []);
    return <Box padding="xl"><div role={type === 'error' ? 'alert' : undefined}>
        <EmptyState level={1} title={header} actions={action}>{children}</EmptyState>
    </div></Box>;
}
