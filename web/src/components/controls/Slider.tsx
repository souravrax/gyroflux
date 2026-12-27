// SPDX-License-Identifier: GPL-3.0-or-later
import { Slider as UISlider } from '../../ui';
import type { SliderProps as UISliderProps } from '../../ui';

export type SliderProps = UISliderProps;

export function Slider(props: SliderProps) {
  return <UISlider {...props} />;
}

export default Slider;
