// The one shape for "nothing here": a heading, one line saying why, and what to do next.
import React, {ReactNode} from 'react';

export interface EmptyStateProps {
    title: ReactNode;
    /** h1 when the state is the whole page (404, a failed page load); h2 inside a page */
    level?: 1 | 2 | 3;
    /** one line: why there is nothing, in the person's terms */
    children?: ReactNode;
    /** the way out: usually one button */
    actions?: ReactNode;
}

export function EmptyState({title, level = 2, children, actions}: EmptyStateProps) {
    const Heading = `h${level}` as 'h1' | 'h2' | 'h3';
    return <section className={`ui-empty ui-empty--h${level}`}>
        <Heading className="ui-empty__title">{title}</Heading>
        {children && <p className="ui-empty__text">{children}</p>}
        {actions && <div className="ui-empty__actions">{actions}</div>}
    </section>;
}
