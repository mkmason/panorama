import { CustomizerPropertyType, QuerySelector, getTextShadowFast } from 'common/hud-customizer';

/**
 * Customizer settings shared by this fork's own HUD elements, so they look and are set up the same way. Their CSS is in
 * styles/abstract/custom-hud.scss, and every setting still needs a default in hud_default.kv3.
 */

/**
 * Background, border and corners of an element's panel.
 * @param targetPanel Leave out for the registered panel itself (selectors only find its descendants)
 */
export const panelStyles = (targetPanel?: QuerySelector) => ({
	// Not called backgroundColor: that is what layouts saved with the old transparent backgrounds have
	panelColor: {
		name: $.Localize('#Customizer_BackgroundColor'),
		type: CustomizerPropertyType.COLOR_PICKER as const,
		targetPanel,
		styleProperty: 'backgroundColor' as const
	},
	borderColor: {
		name: 'Border Color',
		type: CustomizerPropertyType.COLOR_PICKER as const,
		targetPanel,
		styleProperty: 'borderColor' as const
	},
	cornerRadius: {
		name: 'Corner Radius',
		type: CustomizerPropertyType.NUMBER_ENTRY as const,
		targetPanel,
		styleProperty: 'borderRadius' as const,
		valueFn: (value: number) => `${value}px`,
		settingProps: { min: 0, max: 20, increment: 1 }
	}
});

export const fontStyle = (targetPanel: QuerySelector | QuerySelector[]) => ({
	name: $.Localize('#Customizer_Font'),
	type: CustomizerPropertyType.FONT_PICKER as const,
	targetPanel,
	styleProperty: 'fontFamily' as const,
	valueFn: (value: string) => `"${value}"`
});

export const fontSizeStyle = (
	targetPanel: QuerySelector | QuerySelector[],
	name = $.Localize('#Customizer_FontSize')
) => ({
	name,
	type: CustomizerPropertyType.NUMBER_ENTRY as const,
	targetPanel,
	styleProperty: 'fontSize' as const,
	valueFn: (value: number) => `${value}px`,
	settingProps: { min: 1, max: 200 }
});

/** Text colour, with a shadow that fades along with it. */
export const textColorStyle = (
	targetPanel: QuerySelector | QuerySelector[],
	name = $.Localize('#Customizer_FontColor')
) => ({
	name,
	type: CustomizerPropertyType.COLOR_PICKER as const,
	targetPanel,
	styleProperty: 'color' as const,
	callbackFunc: (panel: GenericPanel, value: unknown) => {
		panel.style.textShadowFast = getTextShadowFast(value as rgbaColor, 0.9);
	}
});

/** Checkbox that shows or collapses a panel. */
export const visibilityStyle = (targetPanel: QuerySelector, name: string) => ({
	name,
	type: CustomizerPropertyType.CHECKBOX as const,
	targetPanel,
	styleProperty: 'visibility' as const,
	valueFn: (value: boolean) => (value ? 'visible' : 'collapse') as 'visible' | 'collapse'
});
