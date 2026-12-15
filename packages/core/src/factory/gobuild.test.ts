import { expect, it } from 'vitest'
import { declares, goBuildErrors, goBuildNotes } from './gobuild.js'

const STDERR = `# example.com/m/cart [example.com/m/cart.test]
./cart_test.go:7:9: undefined: Total
./cart_test.go:8:4: c.Discount undefined (type *Cart has no field or method Discount)
./cart_test.go:9:2: undefined: fmt.Sprintx
./other_test.go:3:8: "strings" imported and not used
FAIL	example.com/m/cart [build failed]
./cart_test.go:7:9: undefined: Total
`

it('reads the compiler errors of a go build, with the symbol each misses', () => {
  expect(goBuildErrors(STDERR)).toEqual([
    { file: 'cart_test.go', message: 'undefined: Total', symbol: 'Total' },
    {
      file: 'cart_test.go',
      message: 'c.Discount undefined (type *Cart has no field or method Discount)',
      symbol: 'Discount',
    },
    { file: 'cart_test.go', message: 'undefined: fmt.Sprintx', symbol: 'Sprintx' },
    { file: 'other_test.go', message: '"strings" imported and not used' },
  ])
  expect(goBuildErrors('ok  \texample.com/m/cart\t0.01s\n')).toEqual([])
})

it('tells a declaration of a name in go source', () => {
  const src = `package cart

func Total(items []int) int { return 0 }
func (c *Cart) Discount(p int) {}
func Map[T any](xs []T) []T { return xs }
type Coupon struct{}
var Rate, Fee = 1, 2
const (
\tMaxItems = 10
\tMinItems int = 1
)
`
  for (const name of ['Total', 'Discount', 'Map', 'Coupon', 'Rate', 'Fee', 'MaxItems', 'MinItems'])
    expect(declares(src, name)).toBe(true)
  for (const name of ['Tot', 'Cart', 'items', 'Sprintx']) expect(declares(src, name)).toBe(false)
})

it('a symbol the change adds is told apart from any other build error at the base', () => {
  const added = ['package cart\n\nfunc Total(items []int) int { return 0 }\n']
  expect(goBuildNotes(STDERR, added)).toEqual([
    'build at the base: cart_test.go: undefined: Total (Total is added by the change)',
    'build at the base: cart_test.go: c.Discount undefined (type *Cart has no field or method Discount) (not a symbol the change adds)',
    'build at the base: cart_test.go: undefined: fmt.Sprintx (not a symbol the change adds)',
    'build at the base: other_test.go: "strings" imported and not used (not a symbol the change adds)',
  ])
})
