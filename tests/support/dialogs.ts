import { act } from 'react'

/* A dialog as a person uses it: what it says and offers, wherever in the page it is drawn. */

const named = (selector: string, label: string) => {
  const found = [...document.querySelectorAll<HTMLElement>(selector)].find(
    (el) => el.getAttribute('aria-label') === label || el.textContent?.trim() === label,
  )
  if (!found) throw new Error(`no ${selector} "${label}"`)
  return found
}
const press = (el: HTMLElement, key: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))

export const button = (label: string) => named('button', label) as HTMLButtonElement
export const click = (label: string) => act(async () => button(label).click())
export const alertText = () => document.querySelector('[role=alert]')?.textContent

export const type = (field: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })

/** Opens the select of this name and picks an option. */
export async function pick(select: string, option: string) {
  if (typeof Element.prototype.scrollIntoView !== 'function') Element.prototype.scrollIntoView = () => {}
  await act(async () => press(named('[role=combobox]', select), 'Enter'))
  await act(async () => press(named('[role=option]', option), 'Enter'))
}

/** Opens the menu of this name and picks an item. */
export async function choose(menu: string, item: string) {
  await act(async () => press(named('button', menu), 'Enter'))
  await act(async () => press(named('[role=menuitem]', item), 'Enter'))
}
