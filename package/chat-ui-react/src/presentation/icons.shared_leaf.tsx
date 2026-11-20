import type { IconName } from "./icons.contract.js"
import { createElement } from "react"

/**
 * @shared-leaf-reason: A stateless, presentation-only SVG primitive shared by
 * independent chat, navigation and tool renderers. Its exact vendored node data
 * and renderer form one isolated operation without other local code dependencies.
 * @shared-leaf-alternatives: Passing the icon renderer into every unrelated
 * leaf changes dozens of public presentation signatures; duplicating SVG trees
 * would drift icons and break the consistent visual contract.
 */
// Generated from Lucide icon nodes (ISC license). Do not edit by hand.
export const lucideIconNodes = {
  "panel-right": [
    ["rect", { "width": "18", "height": "18", "x": "3", "y": "3", "rx": "2" }],
    ["path", { "d": "M15 3v18" }]
  ],
  "columns-4": [
    ["rect", { "width": "18", "height": "18", "x": "3", "y": "3", "rx": "2" }],
    ["path", { "d": "M7.5 3v18" }],
    ["path", { "d": "M12 3v18" }],
    ["path", { "d": "M16.5 3v18" }]
  ],
  "house": [
    [
      "path",
      {
        "d": "M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"
      }
    ],
    [
      "path",
      {
        "d": "M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"
      }
    ]
  ],
  "panel": [
    [
      "rect",
      {
        "width": "18",
        "height": "18",
        "x": "3",
        "y": "3",
        "rx": "2"
      }
    ],
    [
      "path",
      {
        "d": "M9 3v18"
      }
    ]
  ],
  "plus": [
    [
      "path",
      {
        "d": "M5 12h14"
      }
    ],
    [
      "path",
      {
        "d": "M12 5v14"
      }
    ]
  ],
  "image": [
    ["rect", { "width": "18", "height": "18", "x": "3", "y": "3", "rx": "2" }],
    ["circle", { "cx": "9", "cy": "9", "r": "2" }],
    ["path", { "d": "m21 15-5-5L5 21" }]
  ],
  "search": [
    [
      "path",
      {
        "d": "m21 21-4.34-4.34"
      }
    ],
    [
      "circle",
      {
        "cx": "11",
        "cy": "11",
        "r": "8"
      }
    ]
  ],
  "settings": [
    [
      "path",
      {
        "d": "M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"
      }
    ],
    [
      "circle",
      {
        "cx": "12",
        "cy": "12",
        "r": "3"
      }
    ]
  ],
  "chevron": [
    [
      "path",
      {
        "d": "m9 18 6-6-6-6"
      }
    ]
  ],
  "down": [
    [
      "path",
      {
        "d": "m6 9 6 6 6-6"
      }
    ]
  ],
  "arrow": [
    [
      "path",
      {
        "d": "m5 12 7-7 7 7"
      }
    ],
    [
      "path",
      {
        "d": "M12 19V5"
      }
    ]
  ],
  "command": [
    [
      "path",
      {
        "d": "m7 11 2-2-2-2"
      }
    ],
    [
      "path",
      {
        "d": "M11 13h4"
      }
    ],
    [
      "rect",
      {
        "width": "18",
        "height": "18",
        "x": "3",
        "y": "3",
        "rx": "2",
        "ry": "2"
      }
    ]
  ],
  "folder": [
    [
      "path",
      {
        "d": "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"
      }
    ]
  ],
  "file": [
    [
      "path",
      {
        "d": "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"
      }
    ],
    [
      "path",
      {
        "d": "M14 2v5a1 1 0 0 0 1 1h5"
      }
    ],
    [
      "path",
      {
        "d": "M10 9H8"
      }
    ],
    [
      "path",
      {
        "d": "M16 13H8"
      }
    ],
    [
      "path",
      {
        "d": "M16 17H8"
      }
    ]
  ],
  "globe": [
    [
      "circle",
      {
        "cx": "12",
        "cy": "12",
        "r": "10"
      }
    ],
    [
      "path",
      {
        "d": "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"
      }
    ],
    [
      "path",
      {
        "d": "M2 12h20"
      }
    ]
  ],
  "globe-off": [
    ["path", { "d": "M10.114 4.462A14.5 14.5 0 0 1 12 2a10 10 0 0 1 9.313 13.643" }],
    ["path", { "d": "M15.557 15.556A14.5 14.5 0 0 1 12 22 10 10 0 0 1 4.929 4.929" }],
    ["path", { "d": "M15.892 10.234A14.5 14.5 0 0 0 12 2a10 10 0 0 0-3.643.687" }],
    ["path", { "d": "M17.656 12H22" }],
    ["path", { "d": "M19.071 19.071A10 10 0 0 1 12 22 14.5 14.5 0 0 1 8.44 8.45" }],
    ["path", { "d": "M2 12h10" }],
    ["path", { "d": "m2 2 20 20" }]
  ],
  "check": [
    [
      "path",
      {
        "d": "M20 6 9 17l-5-5"
      }
    ]
  ],
  "copy": [
    [
      "rect",
      {
        "width": "14",
        "height": "14",
        "x": "8",
        "y": "8",
        "rx": "2",
        "ry": "2"
      }
    ],
    [
      "path",
      {
        "d": "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"
      }
    ]
  ],
  "close": [
    [
      "path",
      {
        "d": "M18 6 6 18"
      }
    ],
    [
      "path",
      {
        "d": "m6 6 12 12"
      }
    ]
  ],
  "dots": [
    [
      "circle",
      {
        "cx": "12",
        "cy": "12",
        "r": "1"
      }
    ],
    [
      "circle",
      {
        "cx": "19",
        "cy": "12",
        "r": "1"
      }
    ],
    [
      "circle",
      {
        "cx": "5",
        "cy": "12",
        "r": "1"
      }
    ]
  ],
  "brain": [
    [
      "path",
      {
        "d": "M12 18V5"
      }
    ],
    [
      "path",
      {
        "d": "M15 13a4.17 4.17 0 0 1-3-4 4.17 4.17 0 0 1-3 4"
      }
    ],
    [
      "path",
      {
        "d": "M17.598 6.5A3 3 0 1 0 12 5a3 3 0 1 0-5.598 1.5"
      }
    ],
    [
      "path",
      {
        "d": "M17.997 5.125a4 4 0 0 1 2.526 5.77"
      }
    ],
    [
      "path",
      {
        "d": "M18 18a4 4 0 0 0 2-7.464"
      }
    ],
    [
      "path",
      {
        "d": "M19.967 17.483A4 4 0 1 1 12 18a4 4 0 1 1-7.967-.517"
      }
    ],
    [
      "path",
      {
        "d": "M6 18a4 4 0 0 1-2-7.464"
      }
    ],
    [
      "path",
      {
        "d": "M6.003 5.125a4 4 0 0 0-2.526 5.77"
      }
    ]
  ],
  "stop": [
    [
      "rect",
      {
        "width": "18",
        "height": "18",
        "x": "3",
        "y": "3",
        "rx": "2"
      }
    ]
  ],
  "sun": [
    [
      "circle",
      {
        "cx": "12",
        "cy": "12",
        "r": "4"
      }
    ],
    [
      "path",
      {
        "d": "M12 2v2"
      }
    ],
    [
      "path",
      {
        "d": "M12 20v2"
      }
    ],
    [
      "path",
      {
        "d": "m4.93 4.93 1.41 1.41"
      }
    ],
    [
      "path",
      {
        "d": "m17.66 17.66 1.41 1.41"
      }
    ],
    [
      "path",
      {
        "d": "M2 12h2"
      }
    ],
    [
      "path",
      {
        "d": "M20 12h2"
      }
    ],
    [
      "path",
      {
        "d": "m6.34 17.66-1.41 1.41"
      }
    ],
    [
      "path",
      {
        "d": "m19.07 4.93-1.41 1.41"
      }
    ]
  ],
  "moon": [
    [
      "path",
      {
        "d": "M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"
      }
    ]
  ],
  "messages-square": [
    [
      "path",
      {
        "d": "M16 10a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 14.286V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"
      }
    ],
    [
      "path",
      {
        "d": "M20 9a2 2 0 0 1 2 2v10.286a.71.71 0 0 1-1.212.502l-2.202-2.202A2 2 0 0 0 17.172 19H10a2 2 0 0 1-2-2v-1"
      }
    ]
  ],
  "square-pen": [
    [
      "path",
      {
        "d": "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"
      }
    ],
    [
      "path",
      {
        "d": "M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"
      }
    ]
  ],
  "folder-open": [
    [
      "path",
      {
        "d": "m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"
      }
    ]
  ],
  "compass": [
    [
      "circle",
      {
        "cx": "12",
        "cy": "12",
        "r": "10"
      }
    ],
    [
      "path",
      {
        "d": "m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z"
      }
    ]
  ],
  "book-open": [
    [
      "path",
      {
        "d": "M12 7v14"
      }
    ],
    [
      "path",
      {
        "d": "M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"
      }
    ]
  ],
  "folder-code": [
    [
      "path",
      {
        "d": "M10 10.5 8 13l2 2.5"
      }
    ],
    [
      "path",
      {
        "d": "m14 10.5 2 2.5-2 2.5"
      }
    ],
    [
      "path",
      {
        "d": "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"
      }
    ]
  ],
  "file-plus-2": [
    [
      "path",
      {
        "d": "M11.35 22H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.706.706l3.588 3.588A2.4 2.4 0 0 1 20 8v5.35"
      }
    ],
    [
      "path",
      {
        "d": "M14 2v5a1 1 0 0 0 1 1h5"
      }
    ],
    [
      "path",
      {
        "d": "M14 19h6"
      }
    ],
    [
      "path",
      {
        "d": "M17 16v6"
      }
    ]
  ],
  "pencil": [
    [
      "path",
      {
        "d": "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"
      }
    ],
    [
      "path",
      {
        "d": "m15 5 4 4"
      }
    ]
  ],
  "radar": [
    [
      "path",
      {
        "d": "M19.07 4.93A10 10 0 0 0 6.99 3.34"
      }
    ],
    [
      "path",
      {
        "d": "M4 6h.01"
      }
    ],
    [
      "path",
      {
        "d": "M2.29 9.62A10 10 0 1 0 21.31 8.35"
      }
    ],
    [
      "path",
      {
        "d": "M16.24 7.76A6 6 0 1 0 8.23 16.67"
      }
    ],
    [
      "path",
      {
        "d": "M12 18h.01"
      }
    ],
    [
      "path",
      {
        "d": "M17.99 11.66A6 6 0 0 1 15.77 16.67"
      }
    ],
    [
      "circle",
      {
        "cx": "12",
        "cy": "12",
        "r": "2"
      }
    ],
    [
      "path",
      {
        "d": "m13.41 10.59 5.66-5.66"
      }
    ]
  ],
  "list-todo": [
    [
      "path",
      {
        "d": "M13 5h8"
      }
    ],
    [
      "path",
      {
        "d": "M13 12h8"
      }
    ],
    [
      "path",
      {
        "d": "M13 19h8"
      }
    ],
    [
      "path",
      {
        "d": "m3 17 2 2 4-4"
      }
    ],
    [
      "rect",
      {
        "x": "3",
        "y": "4",
        "width": "6",
        "height": "6",
        "rx": "1"
      }
    ]
  ],
  "square-terminal": [
    [
      "path",
      {
        "d": "m7 11 2-2-2-2"
      }
    ],
    [
      "path",
      {
        "d": "M11 13h4"
      }
    ],
    [
      "rect",
      {
        "width": "18",
        "height": "18",
        "x": "3",
        "y": "3",
        "rx": "2",
        "ry": "2"
      }
    ]
  ],
  "layers-3": [
    [
      "path",
      {
        "d": "M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"
      }
    ],
    [
      "path",
      {
        "d": "M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12"
      }
    ],
    [
      "path",
      {
        "d": "M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17"
      }
    ]
  ],
  "circle-stop": [
    [
      "circle",
      {
        "cx": "12",
        "cy": "12",
        "r": "10"
      }
    ],
    [
      "rect",
      {
        "x": "9",
        "y": "9",
        "width": "6",
        "height": "6",
        "rx": "1"
      }
    ]
  ],
  "scroll-text": [
    [
      "path",
      {
        "d": "M15 12h-5"
      }
    ],
    [
      "path",
      {
        "d": "M15 8h-5"
      }
    ],
    [
      "path",
      {
        "d": "M19 17V5a2 2 0 0 0-2-2H4"
      }
    ],
    [
      "path",
      {
        "d": "M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3"
      }
    ]
  ],
  "keyboard": [
    [
      "path",
      {
        "d": "M10 8h.01"
      }
    ],
    [
      "path",
      {
        "d": "M12 12h.01"
      }
    ],
    [
      "path",
      {
        "d": "M14 8h.01"
      }
    ],
    [
      "path",
      {
        "d": "M16 12h.01"
      }
    ],
    [
      "path",
      {
        "d": "M18 8h.01"
      }
    ],
    [
      "path",
      {
        "d": "M6 8h.01"
      }
    ],
    [
      "path",
      {
        "d": "M7 16h10"
      }
    ],
    [
      "path",
      {
        "d": "M8 12h.01"
      }
    ],
    [
      "rect",
      {
        "width": "20",
        "height": "16",
        "x": "2",
        "y": "4",
        "rx": "2"
      }
    ]
  ],
  "activity": [
    [
      "path",
      {
        "d": "M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"
      }
    ]
  ],
  "maximize": [
    [
      "path",
      {
        "d": "M8 3H5a2 2 0 0 0-2 2v3"
      }
    ],
    [
      "path",
      {
        "d": "M21 8V5a2 2 0 0 0-2-2h-3"
      }
    ],
    [
      "path",
      {
        "d": "M3 16v3a2 2 0 0 0 2 2h3"
      }
    ],
    [
      "path",
      {
        "d": "M16 21h3a2 2 0 0 0 2-2v-3"
      }
    ]
  ],
  "square-x": [
    [
      "rect",
      {
        "width": "18",
        "height": "18",
        "x": "3",
        "y": "3",
        "rx": "2",
        "ry": "2"
      }
    ],
    [
      "path",
      {
        "d": "m15 9-6 6"
      }
    ],
    [
      "path",
      {
        "d": "m9 9 6 6"
      }
    ]
  ],
  "chevron-up": [
    [
      "path",
      {
        "d": "m18 15-6-6-6 6"
      }
    ]
  ],
  "shield-question": [
    [
      "path",
      {
        "d": "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"
      }
    ],
    [
      "path",
      {
        "d": "M9.1 9a3 3 0 0 1 5.82 1c0 2-3 3-3 3"
      }
    ],
    [
      "path",
      {
        "d": "M12 17h.01"
      }
    ]
  ],
  "folder-check": [
    [
      "path",
      {
        "d": "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"
      }
    ],
    [
      "path",
      {
        "d": "m9 13 2 2 4-4"
      }
    ]
  ],
  "plug": [
    ["path", { "d": "M12 22v-5" }],
    ["path", { "d": "M15 8V2" }],
    ["path", { "d": "M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z" }],
    ["path", { "d": "M9 8V2" }]
  ],
  // Robot group composed from Lucide Bot (ISC), glyph paths preserved verbatim.
  "bots": [
    [
      "path",
      {
        "d": "M12 8V4H8",
        "transform": "translate(0 4) scale(.55)"
      }
    ],
    [
      "rect",
      {
        "width": "16",
        "height": "12",
        "x": "4",
        "y": "8",
        "rx": "2",
        "transform": "translate(0 4) scale(.55)"
      }
    ],
    [
      "path",
      {
        "d": "M2 14h2",
        "transform": "translate(0 4) scale(.55)"
      }
    ],
    [
      "path",
      {
        "d": "M20 14h2",
        "transform": "translate(0 4) scale(.55)"
      }
    ],
    [
      "path",
      {
        "d": "M15 13v2",
        "transform": "translate(0 4) scale(.55)"
      }
    ],
    [
      "path",
      {
        "d": "M9 13v2",
        "transform": "translate(0 4) scale(.55)"
      }
    ],
    [
      "path",
      {
        "d": "M12 8V4H8",
        "transform": "translate(11.5 4) scale(.55)"
      }
    ],
    [
      "rect",
      {
        "width": "16",
        "height": "12",
        "x": "4",
        "y": "8",
        "rx": "2",
        "transform": "translate(11.5 4) scale(.55)"
      }
    ],
    [
      "path",
      {
        "d": "M2 14h2",
        "transform": "translate(11.5 4) scale(.55)"
      }
    ],
    [
      "path",
      {
        "d": "M20 14h2",
        "transform": "translate(11.5 4) scale(.55)"
      }
    ],
    [
      "path",
      {
        "d": "M15 13v2",
        "transform": "translate(11.5 4) scale(.55)"
      }
    ],
    [
      "path",
      {
        "d": "M9 13v2",
        "transform": "translate(11.5 4) scale(.55)"
      }
    ]
  ],
  "diff": [
    ["path", { "d": "M12 3v14" }],
    ["path", { "d": "M5 10h14" }],
    ["path", { "d": "M5 21h14" }]
  ],
  // These are unmodified official Lucide v1.65.0 icon nodes.
  "message-square-plus": [
    [
      "path",
      {
        "d": "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"
      }
    ],
    [
      "path",
      {
        "d": "M12 8v6"
      }
    ],
    [
      "path",
      {
        "d": "M9 11h6"
      }
    ]
  ],
  "message-square-more": [
    [
      "path",
      {
        "d": "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"
      }
    ],
    [
      "path",
      {
        "d": "M12 11h.01"
      }
    ],
    [
      "path",
      {
        "d": "M16 11h.01"
      }
    ],
    [
      "path",
      {
        "d": "M8 11h.01"
      }
    ]
  ],
  "info": [
    [
      "circle",
      {
        "cx": "12",
        "cy": "12",
        "r": "10"
      }
    ],
    [
      "path",
      {
        "d": "M12 16v-4"
      }
    ],
    [
      "path",
      {
        "d": "M12 8h.01"
      }
    ]
  ]
} as const satisfies Record<IconName, unknown>

/** Actual Lucide SVG nodes, vendored for a standalone Electron renderer. */
export type { IconName } from "./icons.contract.js"
export function Icon({
  name, size = 18, className = "",
}: { name: IconName; size?: number; className?: string }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
    strokeLinejoin="round" aria-hidden="true">
    {lucideIconNodes[name].map(([tag, attrs], index) =>
      createElement(tag, { ...attrs, key: index }))}
  </svg>
}

/** Personalization uses adjustable sliders, not the application settings cog. */
export function PersonalizationIcon({ size = 20 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true">
    <path d="M4 7h7m4 0h5M4 17h3m4 0h9"/>
    <circle cx="13" cy="7" r="2"/>
    <circle cx="9" cy="17" r="2"/>
  </svg>
}
