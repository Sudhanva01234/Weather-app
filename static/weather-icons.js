// Weather pictures for the main page, chosen from the weather description.
// Their colours (wi-sun, wi-cloud...) are defined once at the top of index.html.
const ICON_PARTS = {
    sun: `<g stroke="#ffb627" stroke-width="3" stroke-linecap="round"><path d="M32 6v5M32 53v5M6 32h5M53 32h5M13.600 13.600l3.600 3.600M46.800 46.800l3.600 3.600M13.600 50.400l3.600-3.600M46.800 17.200l3.600-3.600"/></g><circle cx="32" cy="32" r="14" fill="url(#wi-sun)"/>`,
    moon: `<path d="M50 38A20 20 0 1 1 27 13a16 16 0 0 0 23 25z" fill="url(#wi-moon)"/>`,
    smallSun: `<g transform="translate(20 -3) scale(.68)"><g stroke="#ffb627" stroke-width="3.500" stroke-linecap="round"><path d="M32 6v5M53 32h5M13.600 13.600l3.600 3.600M46.800 46.800l3.600 3.600M46.800 17.200l3.600-3.600"/></g><circle cx="32" cy="32" r="14" fill="url(#wi-sun)"/></g>`,
    smallMoon: `<g transform="translate(24 -2) scale(.6)"><path d="M50 38A20 20 0 1 1 27 13a16 16 0 0 0 23 25z" fill="url(#wi-moon)"/></g>`,
    cloud: fill => `<path d="M17 46a11 11 0 0 1-1.500-21.900A15 15 0 0 1 44 22.500 12 12 0 0 1 46 46z" fill="url(#${fill})"/>`,
    rain: `<g stroke="#3b82f6" stroke-width="3" stroke-linecap="round"><path d="m21 50-3 7M32 50l-3 7M43 50l-3 7"/></g>`,
    bolt: `<path d="m34 41-9 11h6l-3 10 11-13h-6l4-8z" fill="#ffc62b" stroke="#e08a00" stroke-width=".8"/>`,
    snow: `<g fill="#fff" stroke="#7fb0f5" stroke-width="1.500"><circle cx="20" cy="53" r="2.600"/><circle cx="32" cy="57" r="2.600"/><circle cx="44" cy="53" r="2.600"/></g>`,
    fog: `<g stroke="#e8eefa" stroke-width="4" stroke-linecap="round"><path d="M10 45h34M18 53h36M12 61h26"/></g>`
};

function weatherIcon(description, night = false) {
    const text = String(description || "").toLowerCase();
    const p = ICON_PARTS;
    const peek = night ? p.smallMoon : p.smallSun;
    let art;
    if (/thunder|storm|squall|tornado/.test(text)) art = p.cloud("wi-dark-cloud") + p.rain + p.bolt;
    else if (/snow|sleet|hail/.test(text)) art = p.cloud("wi-cloud") + p.snow;
    else if (/rain|drizzle/.test(text)) art = (/light|drizzle/.test(text) ? peek : "") + p.cloud("wi-dark-cloud") + p.rain;
    else if (/fog|mist|haze|smoke|dust|sand|ash/.test(text)) art = `<g transform="translate(0 -6)">${night ? p.moon : p.sun}</g>` + p.fog;
    else if (/overcast|broken/.test(text)) art = p.cloud("wi-dark-cloud");
    else if (/mainly clear|clear|sunny/.test(text)) art = night ? p.moon : p.sun;
    else art = peek + p.cloud("wi-cloud");
    return `<svg class="weather-icon" viewBox="0 0 64 64" aria-hidden="true">${art}</svg>`;
}
