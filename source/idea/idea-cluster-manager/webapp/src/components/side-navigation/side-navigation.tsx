/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
 * with the License. A copy of the License is located at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
 * OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
 * and limitations under the License.
 */

import React, {Component} from 'react';
import {AppContext} from "../../common";
import {permittedViews, resolveTask} from "../../navigation/task-navigation";
import Utils from "../../common/utils";
import {IdeaAppNavigationProps} from "../../navigation/navigation-utils";
import {cx, fire, Icon} from "../../ui";
import type {NonCancelableEventHandler} from "../../ui";

// The item shapes pages already build (they came from Cloudscape's SideNavigation).
export declare namespace SideNavigationProps {
    interface Header {text?: string; href: string; logo?: {src: string; alt?: string}}
    interface Link {type: 'link'; text: string; href: string; external?: boolean; externalIconAriaLabel?: string; info?: React.ReactNode}
    interface Divider {type: 'divider'}
    interface Section {type: 'section'; text: string; defaultExpanded?: boolean; items: ReadonlyArray<Item>}
    interface SectionGroup {type: 'section-group'; title: string; items: ReadonlyArray<Item>}
    interface LinkGroup {type: 'link-group'; text: string; href: string; info?: React.ReactNode; items: ReadonlyArray<Item>}
    interface ExpandableLinkGroup {type: 'expandable-link-group'; text: string; href: string; defaultExpanded?: boolean; items: ReadonlyArray<Item>}
    type Item = Link | Divider | Section | SectionGroup | LinkGroup | ExpandableLinkGroup
    interface ChangeDetail {item: Section | ExpandableLinkGroup; expanded: boolean}
    interface FollowDetail {href: string; external?: boolean; text?: string}
}

export interface IdeaSideNavigationProps extends IdeaAppNavigationProps {
    sideNavHeader: SideNavigationProps.Header
    sideNavItems: ReadonlyArray<SideNavigationProps.Item>
    onSideNavChange: NonCancelableEventHandler<SideNavigationProps.ChangeDetail>
    activePath?: string
}

interface IdeaSideNavigationState {
    // section text -> expanded, for sections the user has toggled since this mount
    expanded: Record<string, boolean>
}

class IdeaSideNavigation extends Component<IdeaSideNavigationProps, IdeaSideNavigationState> {

    state: IdeaSideNavigationState = {expanded: {}}

    follow(event: React.MouseEvent, href: string, external?: boolean) {
        // new tab, new window and downloads stay the browser's
        if (external || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0 || !href.startsWith('#')) return
        event.preventDefault()
        this.props.navigate(href.substring(1))
    }

    getActivePath(): string {
        const resolved = resolveTask(this.props.location.pathname, this.props.location.search);
        const first = resolved && permittedViews(resolved.task, AppContext.get())[0];
        if (first) return `#${first.path}`;
        if (Utils.isNotEmpty(this.props.activePath)) {
            return `#${this.props.activePath}`
        } else {
            return `#${this.props.location.pathname}`
        }
    }

    private link(item: {text: string; href: string; external?: boolean; externalIconAriaLabel?: string; info?: React.ReactNode}, active: string) {
        const current = item.href === active
        return <a className={cx('idea-nav__link', current && 'idea-nav__link--current')} href={item.href} aria-current={current ? 'page' : undefined}
                  target={item.external ? '_blank' : undefined} rel={item.external ? 'noopener noreferrer' : undefined}
                  onClick={event => this.follow(event, item.href, item.external)}>
            <span className="idea-nav__mark" aria-hidden="true"/>
            <span className="idea-nav__text">{item.text}</span>
            {item.info}
            {item.external && <><Icon name="external" size="small"/><span className="ui-sr-only">{item.externalIconAriaLabel ?? '(opens in a new tab)'}</span></>}
        </a>
    }

    private items(items: ReadonlyArray<SideNavigationProps.Item>, active: string, path = ''): React.ReactNode {
        return <ul className="idea-nav__list">
            {items.map((item, index) => {
                const key = `${path}${index}`
                if (item.type === 'divider') return <li key={key} role="separator" className="idea-nav__divider"/>
                if (item.type === 'link') return <li key={key}>{this.link(item, active)}</li>
                if (item.type === 'section-group') return <li key={key}>
                    <div className="idea-nav__caption">{item.title}</div>
                    {this.items(item.items, active, `${key}-`)}
                </li>
                if (item.type === 'link-group') return <li key={key}>
                    {this.link(item, active)}
                    {this.items(item.items, active, `${key}-`)}
                </li>
                const expanded = this.state.expanded[item.text] ?? item.defaultExpanded ?? true
                const id = `idea-nav-${key}`
                return <li key={key} className="idea-nav__section">
                    <button type="button" className="idea-nav__caption idea-nav__toggle" aria-expanded={expanded} aria-controls={id}
                            onClick={() => {
                                this.setState({expanded: {...this.state.expanded, [item.text]: !expanded}})
                                fire(this.props.onSideNavChange, {item, expanded: !expanded})
                            }}>
                        <span>{item.text}</span>
                        <Icon name={expanded ? 'angle-up' : 'angle-down'} size="small"/>
                    </button>
                    <div id={id} hidden={!expanded}>
                        {item.type === 'expandable-link-group' && this.link(item, active)}
                        {this.items(item.items, active, `${key}-`)}
                    </div>
                </li>
            })}
        </ul>
    }

    render() {
        const header = this.props.sideNavHeader
        const active = this.getActivePath()
        return (
            <nav className="idea-nav" aria-label="Main">
                {header?.text && <a className="idea-nav__header mono" href={header.href} onClick={event => this.follow(event, header.href)}>{header.text}</a>}
                {this.items(this.props.sideNavItems, active)}
            </nav>
        );
    }
}

export default IdeaSideNavigation
