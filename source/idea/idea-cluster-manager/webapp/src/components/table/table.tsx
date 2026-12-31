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

import React, {Component} from "react";
import {TableProps} from "../../ui"
import {Box, CollectionPreferences, Pagination, PropertyFilter, PropertyFilterProps, Select, sentenceCase, Table, TextFilter} from "../../ui"
import {SocaFilter, SocaUserInputParamMetadata} from "../../client/data-model";
import Utils from "../../common/utils";
import {CollectionPreferencesProps} from "../../ui"
import {AppContext} from "../../common";
import {useCollection} from "../../ui"

export interface IdeaTableProps<T = any> {
    listing: T[]
    /** on a phone, rows become cards of these column ids (see Table cardColumns); without them the
     * cards come from the visible columns */
    cardColumns?: ReadonlyArray<string>
    /** keep the first or last columns in view while a wide table scrolls sideways (last: the cost or actions column) */
    stickyColumns?: {first?: number; last?: number}
    /** more controls on the search row, after the filters (a date range) */
    toolbar?: React.ReactNode
    empty?: React.ReactNode
    header: React.ReactNode
    selectedItems?: T[]
    selectionType?: TableProps.SelectionType
    showPreferences?: boolean
    preferencesKey?: string
    defaultPageSize?: number
    filteringPlaceholder?: string
    onPreferenceChange?: (detail: CollectionPreferencesProps.Preferences<T>) => void
    onSelectionChange?: TableProps<T>['onSelectionChange']
    onRowClick?: TableProps<T>['onRowClick']
    columnDefinitions?: ReadonlyArray<TableProps.ColumnDefinition<T>>
    loading?: boolean
    loadingText?: string
    showFilters?: boolean
    filterType?: 'text' | 'property' | 'select'
    filters?: SocaFilter[]
    selectFilters?: SocaUserInputParamMetadata[]
    onFilter?: (filters: SocaFilter[]) => void
    filteringOptions?: PropertyFilterProps.FilteringOption[]
    filteringProperties?: PropertyFilterProps.FilteringProperty[]
    onPropertyFilterChange?: (query: PropertyFilterProps.Query) => void
    showPaginator?: boolean
    disablePaginator?: boolean;
    currentPage?: number;
    totalPages?: number;
    openEndPaging?: boolean;
    onPage?: (page: number, type: 'next' | 'prev' | 'page') => void;
    variant?: TableProps.Variant
    stickyHeader?: boolean
    defaultSortingColumn?: string;
    defaultSortingDescending?: boolean;
    // the server orders the rows: the header reflects this and nothing sorts in the browser
    serverSorting?: {
        sortingColumn: TableProps.SortingColumn<T>
        sortingDescending: boolean
        onSortingChange: NonNullable<TableProps<T>['onSortingChange']>
    }
    // the listing is one page of many: sorting it would misorder the list
    clientSortingDisabled?: boolean
}

export interface IdeaTableState<T = any> {
    selectedItems: T[]
    filteringText: string
    selectFilterValues: {
        [k: string]: string
    }
    propertyFilterQuery: PropertyFilterProps.Query
    tablePreferences: CollectionPreferencesProps.Preferences<T>
}

export interface IdeaTableSelectFiltersProps {
    onFilter: (filters: SocaFilter[]) => void
    params: SocaUserInputParamMetadata[]
    initialText?: string
    placeholder?: string
}

interface IdeaTableSelectFiltersState {
    textFilterValue: string
    selectFilters: any
}

function buildSelectFilterOptions(params: SocaUserInputParamMetadata[], existing: any = {}) {
    const selectFilters: any = {}
    params.forEach((param) => {
        if (param.name === '$all') {
            return
        }
        const options: any[] = []
        param.choices?.forEach(choice => {
            options.push({
                label: choice.value ? choice.title : sentenceCase(choice.title ?? ''),
                value: choice.value
            })
        })
        const prevSelected = existing[param.name!]?.selectedOption
        const kept = prevSelected ? options.find(opt => opt.value === prevSelected.value) : undefined
        selectFilters[param.name!] = {
            options,
            selectedOption: kept ?? options[0]
        }
    })
    return selectFilters
}

class IdeaTableSelectFilters extends Component<IdeaTableSelectFiltersProps, IdeaTableSelectFiltersState> {
    constructor(props: IdeaTableSelectFiltersProps) {
        super(props);
        this.state = {
            textFilterValue: props.initialText ?? '',
            selectFilters: buildSelectFilterOptions(this.props.params)
        }
    }

    componentDidUpdate(prevProps: IdeaTableSelectFiltersProps) {
        if (prevProps.params !== this.props.params) {
            this.setState({
                selectFilters: buildSelectFilterOptions(this.props.params, this.state.selectFilters)
            })
        }
    }

    // the search text goes; the selects stay as picked
    clearText() {
        this.setState({textFilterValue: ''}, () => this.props.onFilter(this.buildFilters()))
    }

    buildFilters(): SocaFilter[] {
        let result = []
        if (Utils.isNotEmpty(this.state.textFilterValue)) {
            result.push({
                key: '$all',
                value: this.state.textFilterValue
            })
        }
        for (let key in this.state.selectFilters) {
            let filter = this.state.selectFilters[key]
            let selectedOption = filter.selectedOption
            if (Utils.isEmpty(selectedOption.value)) {
                continue
            }
            result.push({
                key: key,
                value: selectedOption.value
            })
        }
        return result
    }

    render() {
        return (
            <>
                <TextFilter
                    key={`table-filter-all`}
                    className="idea-list-view-text-filter"
                    filteringText={this.state.textFilterValue}
                    filteringPlaceholder={this.props.placeholder ?? "Search"}
                    onChange={(event) => {
                        this.setState({
                            textFilterValue: event.detail.filteringText
                        })
                    }}
                    onDelayedChange={(event) => {
                        this.props.onFilter(this.buildFilters())
                    }}
                />
                {Object.keys(this.state.selectFilters).map((key, index) => {
                    return <Select
                        key={`select-filter-${index}`}
                        ariaLabel={this.props.params.find(param => param.name === key)?.title ?? key}
                        options={this.state.selectFilters[key].options}
                        selectedOption={this.state.selectFilters[key].selectedOption}
                        onChange={event => {
                            let selectFilters = this.state.selectFilters
                            selectFilters[key] = {
                                ...selectFilters[key],
                                selectedOption: event.detail.selectedOption
                            }
                            this.setState({
                                selectFilters: selectFilters
                            }, () => {
                                this.props.onFilter(this.buildFilters())
                            })
                        }}
                    />
                })}
            </>
        )
    }
}

// Add an interface for the component ref
export interface IdeaTableRef {
    reset: () => void;
    /** empties the search box and lists again without it */
    clearSearch: () => void;
    clearSelectedItems: () => void;
    setSelectedItems: (items: any[]) => void;
}

// Extend the IdeaTableProps to include the collection props
interface IdeaTableClassProps extends IdeaTableProps {
    collectionProps?: any;
}

// Export the class component
export class IdeaTableClass extends Component<IdeaTableClassProps, IdeaTableState> {

    private selectFilters = React.createRef<IdeaTableSelectFilters>()

    constructor(props: IdeaTableClassProps) {
        super(props);
        this.state = {
            selectedItems: (this.props.selectedItems) ? this.props.selectedItems : [],
            filteringText: '',
            selectFilterValues: {},
            propertyFilterQuery: {
                tokens: [],
                operation: 'and'
            },
            tablePreferences: {
                pageSize: this.getPageSizePreferenceFromLocalStorage(),
                visibleContent: this.getVisibleContentPreferenceFromLocalStorage()
            }
        }
    }

    componentDidMount() {

    }

    // visibleContent is a snapshot of the columns present at mount, so a column added
    // later (a feature flag resolving) would render as hidden until it is added here.
    componentDidUpdate(prevProps: IdeaTableClassProps) {
        const knownColumnIds = (prevProps.columnDefinitions ?? []).map(colDef => `${colDef.id}`)
        const addedColumnIds = (this.props.columnDefinitions ?? [])
            .map(colDef => `${colDef.id}`)
            .filter(colId => !knownColumnIds.includes(colId))
        if (addedColumnIds.length === 0) {
            return
        }
        this.setState({
            tablePreferences: {
                ...this.state.tablePreferences,
                visibleContent: [...(this.state.tablePreferences.visibleContent ?? []), ...addedColumnIds]
            }
        })
    }

    reset() {
        this.setState({
            selectedItems: [],
            filteringText: ''
        })
    }

    clearSearch() {
        const type = this.getFilterType()
        if (type === 'select') {
            this.selectFilters.current?.clearText()
        } else if (type === 'property') {
            const query: PropertyFilterProps.Query = {tokens: [], operation: 'and'}
            this.setState({propertyFilterQuery: query}, () => this.props.onPropertyFilterChange?.(query))
        } else {
            this.setState({filteringText: ''}, () => {
                if (this.props.onFilter && this.props.filters) this.props.onFilter([{key: this.props.filters[0].key, value: ''}])
            })
        }
    }

    clearSelectedItems() {
        this.setState({
            selectedItems: []
        })
    }

    // items must be the objects from the current listing: Cloudscape matches the
    // selection by reference unless a trackBy is given.
    setSelectedItems(items: any[]) {
        this.setState({
            selectedItems: items
        })
    }

    showFilters(): boolean {
        if (this.props.showFilters != null) {
            return this.props.showFilters
        }
        return false
    }

    getFilterType() {
        if (this.props.filterType) {
            return this.props.filterType
        }
        return 'text'
    }

    buildFilters() {
        if (this.getFilterType() === 'property') {
            return (
                <PropertyFilter
                    i18nStrings={{
                        filteringAriaLabel: "your choice",
                        dismissAriaLabel: "Dismiss",
                        filteringPlaceholder: "Search",
                        groupValuesText: "Values",
                        groupPropertiesText: "Properties",
                        operatorsText: "Operators",
                        operationAndText: "and",
                        operationOrText: "or",
                        operatorLessText: "Less than",
                        operatorLessOrEqualText: "Less than or equal",
                        operatorGreaterText: "Greater than",
                        operatorGreaterOrEqualText: "Greater than or equal",
                        operatorContainsText: "Contains",
                        operatorDoesNotContainText: "Does not contain",
                        operatorEqualsText: "Equals",
                        operatorDoesNotEqualText: "Does not equal",
                        editTokenHeader: "Edit filter",
                        propertyText: "Property",
                        operatorText: "Operator",
                        valueText: "Value",
                        cancelActionText: "Cancel",
                        applyActionText: "Apply",
                        allPropertiesLabel: "All properties",
                        tokenLimitShowMore: "Show more",
                        tokenLimitShowFewer: "Show fewer",
                        clearFiltersText: "Clear filters",
                        removeTokenButtonAriaLabel: () => "Remove token",
                        enteredTextLabel: (text: string) => `Use: "${text}"`
                    }}
                    query={this.state.propertyFilterQuery}
                    onChange={(event) => {
                        this.setState({
                            propertyFilterQuery: {
                                tokens: event.detail.tokens,
                                operation: event.detail.operation
                            }
                        }, () => {
                            if (this.props.onPropertyFilterChange) {
                                this.props.onPropertyFilterChange(event.detail)
                            }
                        })
                    }}
                    filteringOptions={(this.props.filteringOptions) ? this.props.filteringOptions : []}
                    filteringProperties={(this.props.filteringProperties) ? this.props.filteringProperties : []}
                />
            )
        } else if (this.getFilterType() === 'select') {
            return <IdeaTableSelectFilters
                ref={this.selectFilters}
                onFilter={this.props.onFilter!}
                params={this.props.selectFilters!}
                initialText={this.state.filteringText}
                placeholder={this.props.filteringPlaceholder}
            />
        } else {
            return (
                <TextFilter
                    filteringText={this.state.filteringText}
                    filteringPlaceholder={this.props.filteringPlaceholder ?? "Search"}
                    onChange={(event) => {
                        this.setState({
                            filteringText: event.detail.filteringText
                        })
                    }}
                    onDelayedChange={(event) => {
                        if (this.props.onFilter && this.props.filters) {
                            this.props.onFilter([
                                {
                                    key: this.props.filters[0].key,
                                    value: event.detail.filteringText
                                }
                            ])
                        }
                    }}
                />
            )
        }
    }

    showPaginator(): boolean {
        if (this.props.showPaginator != null) {
            return this.props.showPaginator
        }
        return false
    }

    buildPaginator() {
        const getCurrentPage = (): number => {
            if (this.props.currentPage) {
                return this.props.currentPage
            }
            return 1
        }

        const getTotalPages = (): number => {
            if (this.props.totalPages) {
                return this.props.totalPages
            }
            return 1
        }

        return <Pagination
            currentPageIndex={getCurrentPage()}
            pagesCount={getTotalPages()}
            ariaLabels={{
                nextPageLabel: 'Next Page',
                previousPageLabel: 'Previous Page',
                pageLabel: pageNumber => `Page ${pageNumber} of all pages`
            }}
            disabled={this.props.disablePaginator}
            openEnd={this.props.openEndPaging}
            onChange={(event) => {
                if (this.props.onPage) {
                    this.props.onPage(event.detail.currentPageIndex, 'page')
                }
            }}
            onNextPageClick={(event) => {
                if (this.props.onPage) {
                    this.props.onPage(event.detail.requestedPageIndex, 'next')
                }
            }}
            onPreviousPageClick={(event) => {
                if (this.props.onPage) {
                    this.props.onPage(event.detail.requestedPageIndex, 'prev')
                }
            }}
        />
    }

    showPreferences(): boolean {
        if (this.props.showPreferences != null) {
            return this.props.showPreferences
        }
        return false
    }

    getPageSizePreferenceFromLocalStorage(): number {
        const defaultPageSize = this.props.defaultPageSize ?? 10
        if (this.props.preferencesKey === undefined)
            return defaultPageSize

        let pageSize = AppContext.get().localStorage().getItem(`${this.getPreferencesKey()}-table-pageSize`)
        if (pageSize === undefined || pageSize === null) {
            return defaultPageSize
        }
        return Utils.asNumber(pageSize)
    }

    getVisibleContentPreferenceFromLocalStorage(): string[] {
        let visibleContent: string[] = []
        this.props.columnDefinitions?.forEach(colDef => {
            if (!colDef.hiddenByDefault) visibleContent.push(colDef.id as string)
        })

        if (this.props.preferencesKey === undefined)
            return visibleContent

        let visibleContentPref = AppContext.get().localStorage().getItem(`${this.getPreferencesKey()}-table-columns`)
        if (visibleContentPref === undefined || visibleContentPref === null) {
            return visibleContent
        }
        let visibleContentDict = JSON.parse(visibleContentPref)
        Object.keys(visibleContentDict).forEach(key => {
            if (!visibleContentDict[key]) {
                // key should be hid
                visibleContent = visibleContent.filter(function (value, _, __) {
                    return value !== key
                })
            } else if (!visibleContent.includes(key) && this.props.columnDefinitions?.some(colDef => colDef.id === key)) {
                // a column the user turned on stays on
                visibleContent.push(key)
            }
        })
        return visibleContent
    }

    savePreferenceToLocalStorage(detail: any) {
        if (this.props.preferencesKey === undefined)
            return

        AppContext.get().localStorage().setItem(`${this.getPreferencesKey()}-table-pageSize`, detail.pageSize)
        let visibleContent: { [k: string]: boolean; } = {}
        this.props.columnDefinitions?.forEach(colDef => {
            if (colDef.id === undefined) {
                return
            }

            let colId = `${colDef.id}` as string
            visibleContent[colId] = detail.visibleContent.includes(colId)
        })

        AppContext.get().localStorage().setItem(`${this.getPreferencesKey()}-table-columns`, JSON.stringify(visibleContent))
    }

    getPreferencesKey() {
        if (this.props.preferencesKey === undefined) {
            return
        }
        return `${this.props.preferencesKey}`
    }

    buildPreferences() {
        let columnPreferences: any[] = []
        this.props.columnDefinitions?.forEach(colDef => {
            columnPreferences.push({
                id: colDef.id,
                label: colDef.header
            })
        })
        return (
            <CollectionPreferences
                title="Preferences"
                confirmLabel="Confirm"
                cancelLabel="Cancel"
                preferences={this.state.tablePreferences}
                onConfirm={({detail}) => {
                    this.savePreferenceToLocalStorage(detail)
                    this.setState({
                        tablePreferences: detail
                    }, () => {
                        if (this.props.onPreferenceChange) {
                            this.props.onPreferenceChange(detail)
                        }
                    })
                }}
                pageSizePreference={{
                    title: "Rows per page",
                    options: [
                        {value: 10, label: "10 rows"},
                        {value: 20, label: "20 rows"},
                        {value: 30, label: "30 rows"},
                        {value: 50, label: "50 rows"},
                        {value: 100, label: "100 rows"}
                    ]
                }}
                visibleContentPreference={{
                    title: "Columns to show",
                    options: [{
                        label: "Columns",
                        options: columnPreferences
                    }]
                }}
            />
        )
    }

    render() {
        return (
            <Table
                {...(this.props.collectionProps || {})}
                loading={this.props.loading}
                loadingText={this.props.loadingText}
                selectionType={this.props.selectionType}
                variant={(this.props.variant) ? this.props.variant : 'full-page'}
                stickyHeader={(typeof this.props.stickyHeader !== 'undefined') ? this.props.stickyHeader : true}
                header={this.props.header}
                pagination={this.showPaginator() && this.buildPaginator()}
                filter={(this.showFilters() || this.props.toolbar) && <div className="idea-table-toolbar">
                    {this.showFilters() && this.buildFilters()}
                    {this.props.toolbar}
                </div>}
                preferences={this.showPreferences() && this.buildPreferences()}
                selectedItems={this.state.selectedItems}
                visibleColumns={this.state.tablePreferences.visibleContent}
                onSelectionChange={(event) => {
                    this.setState({
                        selectedItems: event.detail.selectedItems
                    }, () => {
                        if (this.props.onSelectionChange) {
                            this.props.onSelectionChange(event)
                        }
                    })
                }}
                onRowClick={this.props.onRowClick}
                columnDefinitions={this.props.columnDefinitions!}
                cardColumns={this.props.cardColumns}
                stickyColumns={this.props.stickyColumns}
                items={this.props.listing}
                empty={
                    this.props.empty ?? (
                        <Box textAlign="center" color="inherit">
                            <Box variant="strong">No records</Box>
                        </Box>
                    )
                }
            />
        )
    }
}

// Update the wrapper to use forwardRef
const IdeaTableWrapper = React.forwardRef<IdeaTableRef, IdeaTableProps>((props, ref) => {
    // Get sorted items using the collection hook, but disable pagination
    const { items, collectionProps } = useCollection(props.listing, {
        sorting: props.serverSorting || props.clientSortingDisabled ? undefined : props.defaultSortingColumn ? {
            defaultState: {
                sortingColumn: {
                    sortingField: props.defaultSortingColumn
                },
                isDescending: props.defaultSortingDescending || false
            }
        } : {},
        pagination: undefined // Disable collection hooks pagination - we're using server-side pagination
    });


    // Create a reference to the class component
    const tableRef = React.useRef<IdeaTableClass>(null);

    // Forward methods from the class component to the wrapper ref
    React.useImperativeHandle(ref, () => ({
        reset: () => {
            tableRef.current?.reset();
        },
        clearSearch: () => {
            tableRef.current?.clearSearch();
        },
        clearSelectedItems: () => {
            tableRef.current?.clearSelectedItems();
        },
        setSelectedItems: (items: any[]) => {
            tableRef.current?.setSelectedItems(items);
        }
    }));

    // Pass the sorted items and collection props to the class component, but omit pagination props
    return <IdeaTableClass
        ref={tableRef}
        {...props}
        listing={items as any[]}
        collectionProps={{...collectionProps, ...props.serverSorting}}
    />;
});

// Export the wrapper function as the default
export default IdeaTableWrapper;
