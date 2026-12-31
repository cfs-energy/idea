import {sentenceCase} from './text';
import React, {createContext, ReactNode, useContext} from 'react';
import {cx, SPACE, SpaceSize} from './core';
import {isDataText} from './format';

type Side = 'top' | 'bottom' | 'left' | 'right' | 'horizontal' | 'vertical';
export type BoxSpacing = SpaceSize | Partial<Record<Side, SpaceSize>>;

const spacing = (prefix: 'padding' | 'margin', value?: BoxSpacing): React.CSSProperties => {
    if (value == null) return {};
    if (typeof value === 'string') return {[prefix]: SPACE[value]};
    const style: Record<string, number> = {};
    const set = (side: string, size?: SpaceSize) => size != null && (style[`${prefix}${side}`] = SPACE[size]);
    set('Top', value.vertical); set('Bottom', value.vertical); set('Left', value.horizontal); set('Right', value.horizontal);
    set('Top', value.top); set('Bottom', value.bottom); set('Left', value.left); set('Right', value.right);
    return style;
};

const BOX_TAGS: Record<string, string> = {
    p: 'p', h1: 'h1', h2: 'h2', h3: 'h3', h4: 'h4', h5: 'h5', code: 'code', pre: 'pre', samp: 'samp', span: 'span',
    strong: 'strong', small: 'span', div: 'div', 'awsui-key-label': 'div', 'awsui-value-large': 'span', 'awsui-gen-ai-label': 'span'
};

export interface BoxProps {
    variant?: 'div' | 'span' | 'p' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'strong' | 'small' | 'code' | 'pre' | 'samp' | 'awsui-key-label' | 'awsui-value-large' | 'awsui-gen-ai-label';
    tagOverride?: string;
    color?: 'inherit' | 'text-label' | 'text-body-secondary' | 'text-status-error' | 'text-status-success' | 'text-status-info' | 'text-status-inactive' | 'text-status-warning';
    fontSize?: 'body-s' | 'body-m' | 'heading-xs' | 'heading-s' | 'heading-m' | 'heading-l' | 'heading-xl' | 'display-l';
    fontWeight?: 'light' | 'normal' | 'bold' | 'heavy';
    textAlign?: 'left' | 'center' | 'right';
    float?: 'left' | 'right';
    display?: 'block' | 'inline' | 'inline-block' | 'none';
    padding?: BoxSpacing;
    margin?: BoxSpacing;
    className?: string;
    id?: string;
    'data-testid'?: string;
    children?: ReactNode;
}

export function Box({variant = 'div', tagOverride, color, fontSize, fontWeight, textAlign, float, display, padding, margin, className, id, children, ...rest}: BoxProps) {
    const Tag = (tagOverride ?? BOX_TAGS[variant] ?? 'div') as React.ElementType;
    return <Tag id={id} data-testid={rest['data-testid']}
        className={cx('ui-box', `ui-box--${variant}`, color && `ui-color--${color}`, fontSize && `ui-fs--${fontSize}`, fontWeight && `ui-fw--${fontWeight}`, className)}
        style={{textAlign, float, display, ...spacing('padding', padding), ...spacing('margin', margin)}}>{children}</Tag>;
}

/** Numbers, IDs, paths and code: the mono face with tabular figures. */
export const Mono = ({children, className}: {children?: ReactNode; className?: string}) => <span className={cx('mono', className)}>{children}</span>;

export interface SpaceBetweenProps {
    size: SpaceSize;
    direction?: 'vertical' | 'horizontal';
    alignItems?: 'center' | 'start' | 'end';
    className?: string;
    children?: ReactNode;
}

// Flex gap, no per-child wrappers: fragments and nulls lay out as you'd expect on React 19.
export const SpaceBetween = ({size, direction = 'vertical', alignItems, className, children}: SpaceBetweenProps) =>
    <div className={cx('ui-stack', `ui-stack--${direction}`, className)} style={{gap: SPACE[size], alignItems: alignItems === 'start' ? 'flex-start' : alignItems === 'end' ? 'flex-end' : alignItems}}>{children}</div>;

const BREAKPOINTS = ['default', 'xxs', 'xs', 's', 'm', 'l', 'xl'] as const;
type Breakpoint = typeof BREAKPOINTS[number];
export interface GridProps {
    gridDefinition?: ReadonlyArray<{colspan?: number | Partial<Record<Breakpoint, number>>; offset?: number | Partial<Record<Breakpoint, number>>}>;
    disableGutters?: boolean;
    children?: ReactNode;
}

// 12 columns; each child's span per container-width breakpoint rides on CSS variables (see ui.css).
export function Grid({gridDefinition = [], disableGutters, children}: GridProps) {
    return <div className={cx('ui-grid', disableGutters && 'ui-grid--flush')}>
        {React.Children.toArray(children).map((child, index) => {
            const def = gridDefinition[index] ?? {};
            const style: Record<string, number> = {};
            const vars = (name: string, value?: number | Partial<Record<Breakpoint, number>>) => {
                if (value == null) return;
                if (typeof value === 'number') style[`--${name}-default`] = value;
                else for (const bp of BREAKPOINTS) if (value[bp] != null) style[`--${name}-${bp}`] = value[bp]!;
            };
            vars('span', def.colspan ?? 12);
            vars('offset', def.offset);
            return <div key={index} className="ui-grid__cell" style={style as React.CSSProperties}>{child}</div>;
        })}
    </div>;
}

export interface ColumnLayoutProps {
    columns?: number;
    variant?: 'default' | 'text-grid';
    minColumnWidth?: number;
    borders?: 'none' | 'vertical' | 'horizontal' | 'all';
    className?: string;
    children?: ReactNode;
}

export const ColumnLayout = ({columns = 1, variant = 'default', minColumnWidth = 0, className, children}: ColumnLayoutProps) =>
    <div className={cx('ui-columns', variant === 'text-grid' && 'ui-columns--text-grid', className)}
        style={{'--cols': columns, '--min-col': `${Math.max(minColumnWidth, 160)}px`} as React.CSSProperties}>{children}</div>;

const PanelHeader = createContext(false);

export interface ContainerProps {
    header?: ReactNode;
    footer?: ReactNode;
    variant?: 'default' | 'stacked' | 'embedded';
    disableContentPaddings?: boolean;
    disableHeaderPaddings?: boolean;
    fitHeight?: boolean;
    className?: string;
    id?: string;
    children?: ReactNode;
}

export function Container({header, footer, variant = 'default', disableContentPaddings, disableHeaderPaddings, fitHeight, className, id, children}: ContainerProps) {
    return <section id={id} className={cx('ui-panel', `ui-panel--${variant}`, fitHeight && 'ui-panel--fit', className)}>
        {header && <div className={cx('ui-panel__header', disableHeaderPaddings && 'ui-panel__header--flush')}><PanelHeader.Provider value={true}>{header}</PanelHeader.Provider></div>}
        <div className={cx('ui-panel__body', disableContentPaddings && 'ui-panel__body--flush')}>{children}</div>
        {footer && <div className="ui-panel__footer">{footer}</div>}
    </section>;
}

export interface HeaderProps {
    variant?: 'h1' | 'h2' | 'h3' | 'awsui-h1-sticky';
    headingTagOverride?: 'h1' | 'h2' | 'h3' | 'h4' | 'h5';
    description?: ReactNode;
    actions?: ReactNode;
    counter?: string;
    info?: ReactNode;
    children?: ReactNode;
}

export function Header({variant = 'h2', headingTagOverride, description, actions, counter, info, children}: HeaderProps) {
    const inPanel = useContext(PanelHeader);
    const level = variant === 'awsui-h1-sticky' ? 'h1' : variant;
    const Tag = (headingTagOverride ?? level) as React.ElementType;
    return <div className={cx('ui-header', `ui-header--${level}`, inPanel && 'ui-header--in-panel')}>
        <div className="ui-header__main">
            <div className="ui-header__title-row">
                <Tag className="ui-header__title">{children}{counter && <span className="ui-header__counter mono"> {counter}</span>}</Tag>
                {info && <span className="ui-header__info">{info}</span>}
            </div>
            {description && <div className="ui-header__description">{description}</div>}
        </div>
        {actions && <div className="ui-header__actions">{actions}</div>}
    </div>;
}

export const ContentLayout = ({header, children}: {header?: ReactNode; children?: ReactNode}) =>
    <div className="ui-content-layout">{header && <div className="ui-content-layout__header">{header}</div>}{children}</div>;

/** Styles plain HTML prose (paragraphs, lists, code) from markdown or copy. */
export const TextContent = ({children, className}: {children?: ReactNode; className?: string}) => <div className={cx('ui-prose', className)}>{children}</div>;

export interface KeyValuePairsProps {
    columns?: number;
    items: ReadonlyArray<KeyValuePairs.Item | KeyValuePairs.Group>;
    ariaLabel?: string;
}
export declare namespace KeyValuePairs {
    interface Item {type?: 'pair'; label: ReactNode; value: ReactNode; info?: ReactNode; id?: string}
    interface Group {type: 'group'; title?: ReactNode; items: ReadonlyArray<Item>}
}

const Pair = ({item}: {item: KeyValuePairs.Item}) => <div className="ui-kv__pair">
    <dt className="ui-kv__label">{typeof item.label === 'string' ? sentenceCase(item.label) : item.label}{item.info && <span className="ui-kv__info"> {item.info}</span>}</dt>
    <dd className={cx('ui-kv__value', isDataText(item.value) && 'ui-kv__value--mono')}>{item.value}</dd>
</div>;

export function KeyValuePairs({columns = 1, items, ariaLabel}: KeyValuePairsProps) {
    return <ColumnLayout columns={columns} variant="text-grid">
        {items.map((item, index) => item.type === 'group'
            ? <div key={index} className="ui-kv__group">{item.title && <div className="ui-kv__group-title">{item.title}</div>}<dl className="ui-kv" aria-label={ariaLabel}>{item.items.map((pair, i) => <Pair key={pair.id ?? i} item={pair}/>)}</dl></div>
            : <dl key={item.id ?? index} className="ui-kv" aria-label={ariaLabel}><Pair item={item}/></dl>)}
    </ColumnLayout>;
}
