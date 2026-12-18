import {useRef, useState} from 'react'
import {Alert, Button, FormField, Input, Modal, SpaceBetween} from '../../ui'
import {PasswordStrengthCheck} from '../../components/password-strength-check'
import {PASSWORD_MISMATCH} from '../auth/auth-interfaces'
import AppContext from '../../common/app-context'

/** Change password from My account: the same five rules as sign-in's new-password screen, ticked as you type;
 * the button stays off until the rules pass and both new passwords match. Success signs you out everywhere. */
export default function ChangePasswordDialog({visible, onClose}: {visible: boolean, onClose: () => void}) {
    const [current, setCurrent] = useState('')
    const [next, setNext] = useState('')
    const [confirm, setConfirm] = useState('')
    const [strong, setStrong] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const rules = useRef<PasswordStrengthCheck>(null)
    const mismatch = confirm !== '' && confirm !== next
    const ready = current !== '' && strong && next === confirm && !busy

    const close = () => {
        if (busy) return
        setCurrent(''); setNext(''); setConfirm(''); setStrong(false); setError('')
        onClose()
    }
    const submit = async () => {
        if (!ready) return
        setBusy(true); setError('')
        const auth = AppContext.get().client().auth()
        try {
            await auth.changePassword({old_password: current, new_password: next})
            await auth.globalSignOut({})
            await AppContext.get().auth().logout()
        } catch (failure: any) {
            setError(failure?.message ?? 'Your password was not changed. Try again.')
            setBusy(false)
        }
    }
    const enter = (event: {detail: {key: string}}) => {if (event.detail.key === 'Enter') void submit()}

    return <Modal visible={visible} onDismiss={close} header="Change password"
        footer={<SpaceBetween direction="horizontal" size="s">
            <Button variant="link" disabled={busy} onClick={close}>Cancel</Button>
            <Button variant="primary" loading={busy} loadingText="Changing your password" disabled={!ready} onClick={() => void submit()}>Change password</Button>
        </SpaceBetween>}>
        <SpaceBetween size="m">
            {error && <Alert type="error">{error}</Alert>}
            <FormField label="Current password">
                <Input type="password" value={current} autoComplete={false} autoFocus disabled={busy} onKeyDown={enter}
                    onChange={event => setCurrent(event.detail.value)}/>
            </FormField>
            <FormField label="New password">
                <Input type="password" value={next} autoComplete={false} disabled={busy} onKeyDown={enter}
                    onChange={event => {setNext(event.detail.value); setStrong(rules.current?.checkPassword(event.detail.value) ?? false)}}/>
            </FormField>
            <PasswordStrengthCheck ref={rules}/>
            <FormField label="Confirm new password" errorText={mismatch ? PASSWORD_MISMATCH : undefined}>
                <Input type="password" value={confirm} autoComplete={false} disabled={busy} onKeyDown={enter}
                    onChange={event => setConfirm(event.detail.value)}/>
            </FormField>
            <p className="acct-quiet">Changing it signs you out on every device.</p>
        </SpaceBetween>
    </Modal>
}
