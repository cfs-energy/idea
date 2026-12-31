import React, {useEffect} from 'react';
import {useLocation} from 'react-router-dom';
import {Button, EmptyState} from '../../ui';

/** Opens the header's jump box, the same as pressing Ctrl+K or Cmd+K. */
export const openJumpBox = () => document.dispatchEvent(new KeyboardEvent('keydown', {key: 'k', ctrlKey: true, metaKey: true, bubbles: true}));

/** The page for a route that does not exist: the page's h1, why, the way home and a search. */
export default function NotFound() {
    const {pathname} = useLocation();
    useEffect(() => {
        const previous = document.title;
        document.title = `Page not found · ${window.idea?.app?.title || previous}`;
        return () => { document.title = previous; };
    }, []);
    return <div className="idea-notfound"><EmptyState level={1} title="Page not found" actions={<>
        <Button variant="primary" href="#/home">Go to Home</Button>
        <Button iconName="search" onClick={openJumpBox}>Search pages</Button>
    </>}>
        Nothing lives at <span className="mono">{pathname}</span>. The link may be out of date, or the page has moved.
    </EmptyState></div>;
}
