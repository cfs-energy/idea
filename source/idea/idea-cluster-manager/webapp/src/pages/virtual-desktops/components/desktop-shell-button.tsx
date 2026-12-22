import {useEffect, useRef} from "react";
import {VirtualDesktopSession} from "../../../client/data-model";
import {AppContext} from "../../../common";
import {hasAccess} from "../../../navigation/task-navigation";
import {Button} from "../../../ui";
import {desktopTerminalReason, SHELL_LABEL, shellStore, terminalEnabled, useShell} from "../../home/terminal/shell-store";

/**
 * Whether this desktop can ever have a shell here: a Linux desktop of the signed-in person's own.
 * The server opens a desktop's shell for its owner only, so shared and other people's desktops get no button.
 */
export function offersShell(session: VirtualDesktopSession): boolean {
    const context = AppContext.get()
    return !session.base_os?.includes('windows') && terminalEnabled() && hasAccess(context, 'cluster')
        && (!session.owner || session.owner === context.auth().getUsername())
}

export const openDesktopShell = (session: VirtualDesktopSession) => shellStore.open(`desktop:${session.idea_session_id}`, session.name || 'My desktop')

/**
 * The Shell button beside every Connect, Start and Stop. Off, with the reason, while the desktop is not
 * running; absent where there is never a shell to open.
 */
export function DesktopShellButton({session, variant, className}: {session: VirtualDesktopSession, variant?: 'primary' | 'normal' | 'inline-link', className?: string}) {
    const shell = useShell()
    const offered = offersShell(session)
    const previous = useRef(session.state)
    useEffect(() => {
        if (!offered) return
        // a desktop that just became ready may not have been a target when the list was read
        const becameReady = previous.current !== session.state && session.state === 'READY'
        previous.current = session.state
        void shellStore.loadTargets(AppContext.get().client().terminal(), becameReady)
    }, [offered, session.state])
    if (!offered) return null
    const reason = desktopTerminalReason(session, shell)
    return <Button variant={variant ?? 'normal'} className={className} iconName={variant === 'inline-link' ? undefined : 'command-prompt'} ariaLabel={`Open a shell on ${session.name || 'My desktop'}`}
        disabled={!!reason} disabledReason={reason} onClick={() => openDesktopShell(session)}>{SHELL_LABEL}</Button>
}
