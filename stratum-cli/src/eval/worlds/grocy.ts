/**
 * Un Grocy inventado (despensa, recetas y lista de la compra) detrás de las rutas
 * que usa el conector. De las escrituras, solo sabe las de la lista de la compra:
 * es lo que piden los escenarios; cualquier otra acaba en ERROR del banco.
 *
 * Qué se puede cocinar no está escrito: se calcula con lo que hay, como en Grocy.
 */
import {
  isRecord,
  madridTime,
  type World,
  type WorldItem,
  type WorldReply,
  type WorldRequest,
} from './world.js';

export const GROCY_KEY = 'eval-grocy-key';
const NEVER = '2999-12-31';
const PIECE = 1;
const PACK = 2;
const FRIDGE = 1;
const PANTRY = 2;

interface ProductSeed {
  id: number;
  name: string;
  unit: number;
  location: number;
  stock: number;
  /** Fecha de caducidad; sin ella, no caduca. */
  due?: string;
}

const PRODUCTS: ProductSeed[] = [
  { id: 1, name: 'Huevos', unit: PIECE, location: FRIDGE, stock: 6, due: '2026-11-24' },
  { id: 2, name: 'Setas variadas', unit: PACK, location: FRIDGE, stock: 1, due: '2026-11-13' },
  { id: 3, name: 'Espinacas frescas', unit: PACK, location: FRIDGE, stock: 1, due: '2026-11-12' },
  { id: 4, name: 'Masa quebrada', unit: PACK, location: FRIDGE, stock: 0 },
  { id: 5, name: 'Nata para cocinar', unit: PACK, location: FRIDGE, stock: 0 },
  { id: 6, name: 'Arroz redondo', unit: PACK, location: PANTRY, stock: 2 },
  { id: 7, name: 'Atún en lata', unit: PIECE, location: PANTRY, stock: 5 },
  { id: 8, name: 'Lentejas pardinas', unit: PACK, location: PANTRY, stock: 1 },
  { id: 9, name: 'Chorizo', unit: PIECE, location: FRIDGE, stock: 0 },
  { id: 10, name: 'Leche', unit: PACK, location: FRIDGE, stock: 3, due: '2026-12-20' },
];

/** Receta → ingredientes enlazados, `[producto, cantidad]`. */
const RECIPES: { id: number; name: string; steps: string; needs: [number, number][] }[] = [
  {
    id: 1,
    name: 'Revuelto de setas',
    steps: 'Saltea las setas y cuaja los huevos batidos a fuego lento.',
    needs: [
      [1, 4],
      [2, 1],
    ],
  },
  {
    id: 2,
    name: 'Quiche de espinacas',
    steps: 'Forra el molde con la masa, rellena con las espinacas, la nata y los huevos y hornea.',
    needs: [
      [4, 1],
      [3, 1],
      [5, 1],
      [1, 3],
    ],
  },
  {
    id: 3,
    name: 'Arroz con atún',
    steps: 'Cuece el arroz y mezcla con el atún.',
    needs: [
      [6, 1],
      [7, 2],
    ],
  },
  {
    // Sin ingredientes enlazados: Grocy la da por posible, y falta el chorizo.
    id: 4,
    name: 'Lentejas de la abuela',
    steps: 'Lentejas, un chorizo entero y una hora a fuego lento.',
    needs: [],
  },
];

interface ShoppingRow {
  id: number;
  shopping_list_id: number;
  product_id: number;
  amount: number;
  qu_id: number;
  note: string | null;
  done: number;
}

export class GrocyWorld implements World {
  private readonly shopping: ShoppingRow[] = [
    // La nata que falta para la quiche ya está apuntada.
    this.row(1, 5, 1),
    this.row(2, 10, 2),
  ];
  private nextRow = 3;

  constructor(private readonly now: () => number) {}

  private row(id: number, product: number, amount: number, note: string | null = null) {
    const unit = PRODUCTS.find((p) => p.id === product)!.unit;
    return { id, shopping_list_id: 1, product_id: product, amount, qu_id: unit, note, done: 0 };
  }

  private listed(product: number): number {
    return this.shopping
      .filter((r) => r.product_id === product)
      .reduce((sum, r) => sum + r.amount, 0);
  }

  /** Lo que falta de una receta: contando solo la despensa, y también la compra. */
  private missing(
    recipe: (typeof RECIPES)[number],
  ): { product: number; stock: number; net: number }[] {
    return recipe.needs
      .map(([product, amount]) => {
        const stock = amount - PRODUCTS.find((p) => p.id === product)!.stock;
        return { product, stock, net: stock - this.listed(product) };
      })
      .filter((m) => m.stock > 0);
  }

  handle(req: WorldRequest): WorldReply | null {
    if (req.headers['grocy-api-key'] !== GROCY_KEY) {
      return { status: 401, json: { error_message: 'Unauthorized' } };
    }
    const path = req.path.replace(/^\/api/, '');
    return req.method === 'GET' ? this.read(path, req.query) : this.write(path, req.body);
  }

  private read(path: string, query: URLSearchParams): WorldReply | null {
    const stock = PRODUCTS.filter((p) => p.stock > 0).map((p) => ({
      product_id: p.id,
      amount: p.stock,
      amount_aggregated: p.stock,
      amount_opened: 0,
      amount_opened_aggregated: 0,
      is_aggregated_amount: 0,
      best_before_date: p.due ?? NEVER,
      due_type: 2,
    }));
    switch (path) {
      case '/system/info':
        return { json: { grocy_version: { Version: '4.7.1' } } };
      case '/stock':
        return { json: stock };
      case '/stock/volatile': {
        const today = madridTime(this.now()).slice(0, 10);
        const days = Number(query.get('due_soon_days') ?? 5);
        const limit = new Date(Date.parse(`${today}T12:00:00Z`) + days * 86_400_000)
          .toISOString()
          .slice(0, 10);
        return {
          json: {
            due_products: stock.filter(
              (s) => s.best_before_date >= today && s.best_before_date <= limit,
            ),
            overdue_products: [],
            expired_products: stock.filter((s) => s.best_before_date < today),
            missing_products: [],
          },
        };
      }
      case '/recipes/fulfillment':
        return {
          json: RECIPES.map((r) => {
            const missing = this.missing(r);
            return {
              id: 1,
              recipe_id: r.id,
              need_fulfilled: missing.length === 0 ? 1 : 0,
              need_fulfilled_with_shopping_list: missing.every((m) => m.net <= 0) ? 1 : 0,
              missing_products_count: missing.length,
              costs: 0,
              costs_per_serving: 0,
              prices_incomplete: 1,
            };
          }),
        };
      case '/objects/products':
        return {
          json: PRODUCTS.map((p) => ({
            id: p.id,
            name: p.name,
            product_group_id: null,
            active: 1,
            location_id: p.location,
            qu_id_stock: p.unit,
            min_stock_amount: 0,
            default_best_before_days: 0,
            disable_open: 0,
          })),
        };
      case '/objects/quantity_units':
        return {
          json: [
            { id: PIECE, name: 'Unidad', name_plural: 'Unidades' },
            { id: PACK, name: 'Paquete', name_plural: 'Paquetes' },
          ],
        };
      case '/objects/locations':
        return {
          json: [
            { id: FRIDGE, name: 'Nevera' },
            { id: PANTRY, name: 'Despensa' },
          ],
        };
      case '/objects/recipes':
        return {
          json: RECIPES.map((r) => ({
            id: r.id,
            name: r.name,
            description: `<p>${r.steps}</p>`,
            base_servings: 2,
            desired_servings: 2,
            type: 'normal',
          })),
        };
      case '/objects/recipes_pos':
        return {
          json: RECIPES.flatMap((r) =>
            r.needs.map(([product, amount]) => ({
              recipe_id: r.id,
              product_id: product,
              amount,
              note: null,
              qu_id: PRODUCTS.find((p) => p.id === product)!.unit,
              ingredient_group: null,
            })),
          ),
        };
      case '/objects/shopping_list':
        return { json: this.shopping };
      case '/objects/shopping_lists':
        return { json: [{ id: 1, name: 'Lista de la compra' }] };
      case '/objects/recipes_nestings':
      case '/objects/product_groups':
      case '/objects/meal_plan':
      case '/objects/meal_plan_sections':
        return { json: [] };
      default:
        return null;
    }
  }

  private write(path: string, body: unknown): WorldReply | null {
    const recipe =
      /^\/recipes\/(\d+)\/add-not-fulfilled-products-to-shoppinglist$/.exec(path)?.[1] ?? null;
    if (recipe !== null) {
      const r = RECIPES.find((x) => String(x.id) === recipe);
      if (!r) return null;
      for (const m of this.missing(r)) if (m.net > 0) this.add(m.product, m.net, null);
      return { status: 204 };
    }
    if (!isRecord(body)) return null;
    const product = PRODUCTS.find((p) => p.id === body.product_id);
    const amount = body.product_amount;
    if (!product || typeof amount !== 'number') return null;
    if (path === '/stock/shoppinglist/add-product') {
      this.add(product.id, amount, typeof body.note === 'string' ? body.note : null);
      return { status: 204 };
    }
    if (path === '/stock/shoppinglist/remove-product') {
      const i = this.shopping.findIndex((r) => r.product_id === product.id);
      const row = this.shopping[i];
      if (row && (row.amount -= amount) <= 0) this.shopping.splice(i, 1);
      return { status: 204 };
    }
    return null;
  }

  private add(product: number, amount: number, note: string | null): void {
    const row = this.shopping.find((r) => r.product_id === product);
    if (row) {
      row.amount += amount;
      row.note = note;
    } else {
      this.shopping.push(this.row(this.nextRow++, product, amount, note));
    }
  }

  state(): Record<string, WorldItem[]> {
    return {
      shopping: this.shopping.map((r) => ({
        product: PRODUCTS.find((p) => p.id === r.product_id)!.name,
        amount: r.amount,
        note: r.note,
      })),
    };
  }
}
