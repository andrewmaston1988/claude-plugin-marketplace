/** A link that only changes part of the page keeps the scroll position; one that opens a page starts at its top. */
export const linkScroll = (inPlace: boolean): 'manual' | 'after-transition' => (inPlace ? 'manual' : 'after-transition');
