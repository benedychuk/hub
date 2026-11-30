/** Лого «MK.» (шрифт Twentytwelve Sans C, лише ці три символи — public/fonts/mk-logo.woff2): MK — ink або white залежно від фону, крапка — accent. Поруч мітка «Hub». */
export function LogoMark() {
  return <><b className="logo" aria-label="MK.">MK<em>.</em></b><small>Hub</small></>;
}
