import React, {ReactNode, useId} from 'react';
import {cx, fire, NonCancelableEventHandler} from './core';
import {Icon, IconName} from './icons';
import {Button} from './actions';

export declare namespace AlertProps {
    type Type = 'success' | 'error' | 'warning' | 'info';
}
export interface AlertProps {
    type?: AlertProps.Type;
    header?: ReactNode;
    action?: ReactNode;
    dismissible?: boolean;
    onDismiss?: NonCancelableEventHandler;
    dismissAriaLabel?: string;
    statusIconAriaLabel?: string;
    children?: ReactNode;
}

const ALERT_ICON: Record<AlertProps.Type, IconName> = {success: 'status-positive', error: 'status-negative', warning: 'status-warning', info: 'status-info'};
const ALERT_LABEL: Record<AlertProps.Type, string> = {success: 'Success', error: 'Error', warning: 'Warning', info: 'Info'};

export function Alert({type = 'info', header, action, dismissible, onDismiss, dismissAriaLabel = 'Dismiss', statusIconAriaLabel, children}: AlertProps) {
    return <div className={cx('ui-alert', `ui-alert--${type}`)} role={type === 'error' ? 'alert' : undefined}>
        <span className="ui-alert__icon"><Icon name={ALERT_ICON[type]} size="medium" ariaLabel={statusIconAriaLabel ?? ALERT_LABEL[type]}/></span>
        <div className="ui-alert__body">
            {header && <div className="ui-alert__header">{header}</div>}
            {children && <div className="ui-alert__content">{children}</div>}
        </div>
        {action && <div className="ui-alert__action">{action}</div>}
        {dismissible && <span className="ui-alert__dismiss"><Button variant="icon" iconName="close" ariaLabel={dismissAriaLabel} onClick={() => fire(onDismiss, {})}/></span>}
    </div>;
}

export declare namespace StatusIndicatorProps {
    type Type = 'success' | 'error' | 'warning' | 'info' | 'stopped' | 'pending' | 'in-progress' | 'loading';
    type Color = 'blue' | 'grey' | 'green' | 'red' | 'yellow';
}
export interface StatusIndicatorProps {
    type?: StatusIndicatorProps.Type;
    colorOverride?: StatusIndicatorProps.Color;
    iconAriaLabel?: string;
    wrapText?: boolean;
    children?: ReactNode;
}

const STATUS_TONE: Record<StatusIndicatorProps.Type, string> = {
    success: 'ok', error: 'danger', warning: 'warn', info: 'info', stopped: 'muted', pending: 'muted', 'in-progress': 'info', loading: 'muted'
};
const COLOR_TONE: Record<StatusIndicatorProps.Color, string> = {blue: 'info', grey: 'muted', green: 'ok', red: 'danger', yellow: 'warn'};

/** A dot and coloured text; spinning for loading and in progress. The word carries the state, never colour alone. */
export function StatusIndicator({type = 'success', colorOverride, iconAriaLabel, wrapText = true, children}: StatusIndicatorProps) {
    const tone = colorOverride ? COLOR_TONE[colorOverride] : STATUS_TONE[type];
    const busy = type === 'loading' || type === 'in-progress';
    return <span className={cx('ui-status', `ui-tone--${tone}`, !wrapText && 'ui-status--nowrap')}>
        {busy ? <Icon name="spinner" size="small" ariaLabel={iconAriaLabel}/> : <span className={cx('ui-status__dot', type === 'pending' && 'ui-status__dot--hollow')} role={iconAriaLabel ? 'img' : undefined} aria-label={iconAriaLabel}/>}
        <span className="ui-status__text">{children}</span>
    </span>;
}

export interface BadgeProps {
    color?: 'grey' | 'blue' | 'green' | 'red' | 'severity-critical' | 'severity-high' | 'severity-medium' | 'severity-low' | 'severity-neutral';
    children?: ReactNode;
}
const BADGE_TONE: Record<NonNullable<BadgeProps['color']>, string> = {
    grey: 'muted', blue: 'info', green: 'ok', red: 'danger', 'severity-critical': 'danger', 'severity-high': 'plasma', 'severity-medium': 'warn', 'severity-low': 'info', 'severity-neutral': 'muted'
};
export const Badge = ({color = 'grey', children}: BadgeProps) => <span className={cx('ui-badge', `ui-tone--${BADGE_TONE[color]}`)}>{children}</span>;

export interface SpinnerProps {
    size?: 'normal' | 'big' | 'large';
    variant?: 'normal' | 'disabled' | 'inverted';
    /** set when the spinner stands alone; otherwise it is decorative */
    ariaLabel?: string;
}
export const Spinner = ({size = 'normal', ariaLabel}: SpinnerProps) =>
    <span className="ui-spinner" role={ariaLabel ? 'status' : undefined}><Icon name="spinner" size={size === 'normal' ? 'normal' : size === 'big' ? 'big' : 'large'} ariaLabel={ariaLabel}/></span>;

export interface ProgressBarProps {
    value?: number;
    label?: ReactNode;
    description?: ReactNode;
    additionalInfo?: ReactNode;
    status?: 'in-progress' | 'success' | 'error';
    resultText?: ReactNode;
    resultButtonText?: string;
    onResultButtonClick?: NonCancelableEventHandler;
    variant?: 'standalone' | 'flash' | 'key-value';
    ariaLabel?: string;
}

export function ProgressBar({value = 0, label, description, additionalInfo, status = 'in-progress', resultText, resultButtonText, onResultButtonClick, variant = 'standalone', ariaLabel}: ProgressBarProps) {
    const labelId = useId();
    const clamped = Math.max(0, Math.min(100, value));
    return <div className={cx('ui-progress', `ui-progress--${variant}`)}>
        {label && <div id={labelId} className="ui-progress__label">{label}</div>}
        {description && <div className="ui-progress__description">{description}</div>}
        {status === 'in-progress'
            ? <div className="ui-progress__row">
                <div className="ui-progress__track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(clamped)}
                    aria-label={ariaLabel} aria-labelledby={ariaLabel || !label ? undefined : labelId}>
                    <div className="ui-progress__fill" style={{width: `${clamped}%`}}/>
                </div>
                <span className="ui-progress__value mono">{Math.round(clamped)}%</span>
            </div>
            : <div className="ui-progress__result" role="status">
                <StatusIndicator type={status === 'success' ? 'success' : 'error'}>{resultText}</StatusIndicator>
                {resultButtonText && <Button onClick={() => fire(onResultButtonClick, {})}>{resultButtonText}</Button>}
            </div>}
        {additionalInfo && <div className="ui-progress__info">{additionalInfo}</div>}
    </div>;
}
