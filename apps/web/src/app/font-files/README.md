# Font files kept in the repo

`noto-sans-arabic-switcher.woff2`: Noto Sans Arabic 2.012 (SIL Open Font License, `OFL.txt`) cut to the letters of
"عربي", the Arabic label of the language switchers. On most French and English pages it is the only Arabic text, and
the whole file is 163 KB. Any other Arabic text there still loads the whole file. If `localeLabels.ar` (`packages/i18n`) changes, cut it again from the Arabic file of a build
(the largest `Noto Sans Arabic` one in `.next/static/media`):

    pip install fonttools brotli
    python3 -m fontTools.subset <file>.woff2 --text="عربي" --layout-features='*' --name-IDs='*' \
      --flavor=woff2 --output-file=noto-sans-arabic-switcher.woff2
