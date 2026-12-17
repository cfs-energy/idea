import React from 'react';
import {fireEvent, render, screen} from '@testing-library/react';
import {expect, it, vi} from 'vitest';
import IdeaTimeRangeSlider from './index';

it('reads and reports 24 hour times, shows 12 hour ones and keeps the start before the end', () => {
    const onChange = vi.fn();
    const slider = React.createRef<IdeaTimeRangeSlider>();
    render(<IdeaTimeRangeSlider ref={slider} startTime="09:00" endTime="17:30" onChange={onChange}/>);
    const start = screen.getByRole('slider', {name: 'Start time'});
    const end = screen.getByRole('slider', {name: 'End time'});
    expect(start).toHaveAttribute('aria-valuetext', '09:00am');
    expect(end).toHaveAttribute('aria-valuetext', '05:30pm');
    expect(screen.getByText('09:00am - 05:30pm')).toBeInTheDocument();

    fireEvent.change(start, {target: {value: '0'}});
    expect(onChange).toHaveBeenLastCalledWith('00:00', '17:30');
    expect(start).toHaveAttribute('aria-valuetext', '12:00am');

    // dragged past the end, the start stops at the end
    fireEvent.change(start, {target: {value: '1200'}});
    expect(onChange).toHaveBeenLastCalledWith('17:30', '17:30');
    fireEvent.change(end, {target: {value: '600'}});
    expect(slider.current!.getStartTime()).toBe('17:30');
    expect(slider.current!.getEndTime()).toBe('17:30');
});
