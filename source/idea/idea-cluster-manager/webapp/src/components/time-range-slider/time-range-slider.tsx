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

import React from "react";
import "./time-range-slider.css";

export interface IdeaTimeRangeSliderProps {
    startTime: string
    endTime: string
    onChange?: (start: string, end: string) => void
}

export interface IdeaTimeRangeSliderState {
    values: number[]
}

const MIN = 0
const MAX = 1410
const STEP = 30

/** A start and an end time on one track, in half hours: two native range inputs laid over each other. */
class IdeaTimeRangeSlider extends React.Component<IdeaTimeRangeSliderProps, IdeaTimeRangeSliderState> {


    constructor(props: IdeaTimeRangeSliderProps) {
        super(props);
        this.state = {
            values: [this.convertClockTimeToMinutes(this.props.startTime), this.convertClockTimeToMinutes(this.props.endTime)]
        }
    }

    /**
     * convert 24-hour clock time to minutes
     * @param time
     */
    convertClockTimeToMinutes(time: string): number {
        let tokens = time.split(':')
        let hours = parseInt(tokens[0], 10)
        let minutes = parseInt(tokens[1], 10)
        return (hours * 60) + minutes
    }

    /**
     * converts minutes to 24-hour clock time
     * convert 0 to 00:00
     * convert 1379 to 23:59
     * @param minutes
     */
    convertMinutesToClockTime(minutes: number): string {
        let h = Math.trunc(minutes / 60)
        let m = (minutes % 60)
        return `${h.toFixed().padStart(2, '0')}:${m.toFixed().padStart(2, '0')}`
    }

    /**
     * converts minutes to 12 hour display time with am/pm
     * convert 0 to 12:00am
     * convert 1439 to 11:59pm
     * @param minutes
     */
    convertMinutesToDisplayTime(minutes: number): string {
        const h = Math.trunc(minutes / 60)
        const m = (minutes % 60)
        return `${(h % 12 || 12).toFixed().padStart(2, '0')}:${m.toFixed().padStart(2, '0')}${h > 11 ? 'pm' : 'am'}`
    }

    getStartTime(): string {
        return this.convertMinutesToClockTime(this.state.values[0])
    }

    getEndTime(): string {
        return this.convertMinutesToClockTime(this.state.values[1])
    }

    getDisplayStartTime(): string {
        return this.convertMinutesToDisplayTime(this.state.values[0])
    }

    getDisplayEndTime(): string {
        return this.convertMinutesToDisplayTime(this.state.values[1])
    }

    // the start cannot pass the end, nor the end the start
    private setValue(index: 0 | 1, value: number) {
        const values = [...this.state.values]
        values[index] = index === 0 ? Math.min(value, values[1]) : Math.max(value, values[0])
        this.setState({values}, () => this.props.onChange?.(this.getStartTime(), this.getEndTime()))
    }

    render() {
        const [start, end] = this.state.values
        const percent = (value: number) => `${((value - MIN) / (MAX - MIN)) * 100}%`
        return <div className="idea-time-range">
            <div className="idea-time-range__track" style={{'--from': percent(start), '--to': percent(end)} as React.CSSProperties}>
                <input type="range" aria-label="Start time" aria-valuetext={this.getDisplayStartTime()} min={MIN} max={MAX} step={STEP} value={start}
                       onChange={event => this.setValue(0, Number(event.target.value))}/>
                <input type="range" aria-label="End time" aria-valuetext={this.getDisplayEndTime()} min={MIN} max={MAX} step={STEP} value={end}
                       onChange={event => this.setValue(1, Number(event.target.value))}/>
            </div>
            <strong className="mono">{this.getDisplayStartTime()} - {this.getDisplayEndTime()}</strong>
        </div>
    }

}

export default IdeaTimeRangeSlider
