// ==================== CATEGORY TYPES ====================

export interface CategoryFaq {
  question: string;
  answer: string;
}

// Shapes after createCategorySchema / updateCategorySchema (null clears a field).
export interface CreateCategoryRequest {
  name: string;
  slug?: string;
  description?: string | null;
  seoDescription?: string | null;
  seoContent?: string | null;
  faqs?: CategoryFaq[] | null;
  parentId?: number | null;
  level: number; // 1, 2, or 3
  displayOrder?: number;
  isActive?: boolean;
}

export interface UpdateCategoryRequest {
  name?: string;
  slug?: string;
  description?: string | null;
  seoDescription?: string | null;
  seoContent?: string | null;
  faqs?: CategoryFaq[] | null;
  parentId?: number | null;
  displayOrder?: number;
  isActive?: boolean;
}

export interface CategoryTreeNode {
  name: string;
  description?: string;
  children?: CategoryTreeNode[];
}

export interface CreateCategoryTreeRequest {
  parentId?: number | null;
  nodes: CategoryTreeNode[];
}

export interface CategoryResponse {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  parentId: number | null;
  level: number;
  displayOrder: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  parent?: CategoryResponse;
  children?: CategoryResponse[];
  productCount?: number;
}

// ==================== BRAND TYPES ====================

export interface CreateBrandRequest {
  name: string;
  slug?: string;
  description?: string;
  logoUrl?: string;
  metaTitle?: string;
  metaDescription?: string;
  seoDescription?: string;
  seoContent?: string | null;
  faqs?: unknown;
  isFeatured?: boolean;
  ownerId?: number | null; // vendor this brand is reserved for (superadmin sets)
}

export interface UpdateBrandRequest {
  name?: string;
  slug?: string;
  description?: string;
  logoUrl?: string;
  isActive?: boolean;
  isFeatured?: boolean;
  metaTitle?: string;
  metaDescription?: string;
  seoDescription?: string;
  seoContent?: string | null;
  faqs?: unknown;
  ownerId?: number | null; // reassign / clear brand ownership (superadmin)
}

export interface BrandResponse {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  logoUrl: string | null;
  isActive: boolean;
  isFeatured: boolean;
  createdAt: Date;
  updatedAt: Date;
  productCount?: number;
}

// ==================== PRODUCT TYPES ====================

// Optional color variant (electronics). If a product has colors, each color
// carries its own stock; omit colors for a simple single-stock product.
export interface ProductColorRequest {
  id?: number; // existing colour to update (matched by name when absent)
  name: string;
  hexCode?: string;
  sku?: string;
  imageUrl?: string;
  stockQuantity?: number; // ignored: colour stock is set per vendor offer
  displayOrder?: number;
}

export interface CreateProductRequest {
  name: string;
  longDescription: string;
  price: number;
  originalPrice?: number;
  costPrice: number;
  stockQuantity?: number; // ignored: stock comes from vendor offers
  lowStockThreshold?: number;
  sku: string;
  brandId: number;
  categoryId: number;
  countryOfOrigin?: string;
  isActive?: boolean;
  isFeatured?: boolean;
  homepageFeature?: boolean;
  colors?: ProductColorRequest[];
  metaTitle?: string;
  metaDescription?: string;
  faqs?: CategoryFaq[] | null; // optional product FAQ
  images?: {
    imageUrl: string;
    altText?: string;
    isPrimary: boolean;
    displayOrder: number;
  }[];
  specifications?: {
    key: string;
    value: string;
  }[];
}

export interface UpdateProductRequest {
  name?: string;
  longDescription?: string;
  price?: number;
  originalPrice?: number;
  costPrice?: number;
  stockQuantity?: number;
  lowStockThreshold?: number;
  sku?: string;
  brandId?: number;
  categoryId?: number;
  countryOfOrigin?: string;
  isActive?: boolean;
  isFeatured?: boolean;
  homepageFeature?: boolean;
  colors?: ProductColorRequest[];
  metaTitle?: string;
  metaDescription?: string;
  faqs?: CategoryFaq[] | null; // optional product FAQ
  images?: {
    imageUrl: string;
    altText?: string;
    isPrimary: boolean;
    displayOrder: number;
  }[];
  specifications?: {
    key: string;
    value: string;
  }[];
}

export interface ProductImageRequest {
  imageUrl: string;
  altText?: string;
  isPrimary?: boolean;
  displayOrder?: number;
}

export interface ProductSpecificationRequest {
  key: string;
  value: string;
}

export interface ProductResponse {
  id: number;
  name: string;
  slug: string;
  sku: string | null;

  brandId: number | null;
  categoryId: number | null;

  price: number;
  originalPrice: number | null;
  costPrice?: number | null; // Hidden from customers

  longDescription: string | null;
  countryOfOrigin: string | null;

  stockQuantity: number;
  lowStockThreshold: number;
  stockStatus: "in_stock" | "low_stock" | "out_of_stock";

  isActive: boolean;
  isFeatured: boolean;
  homepageFeature: boolean;
  badges: string[] | null;

  discountPercentage?: number; // Calculated field

  createdAt: Date;
  updatedAt: Date;

  brand?: BrandResponse;
  category?: CategoryResponse;
  images?: ProductImageResponse[];
  specifications?: ProductSpecificationResponse[];
  colors?: ProductColorResponse[];
}

export interface ProductColorResponse {
  id: number;
  name: string;
  hexCode: string | null;
  sku: string | null;
  imageUrl: string | null;
  stockQuantity: number;
  displayOrder: number;
}

export interface ProductImageResponse {
  id: number;
  imageUrl: string;
  altText: string | null;
  isPrimary: boolean;
  displayOrder: number;
}

export interface ProductSpecificationResponse {
  id: number;
  key: string;
  value: string;
}

// ==================== QUERY/FILTER TYPES ====================

export interface ProductQueryParams {
  page?: number;
  limit?: number;
  search?: string; // Search in name, description
  categoryId?: number;
  brandId?: number;
  minPrice?: number;
  maxPrice?: number;
  inStock?: boolean;
  isFeatured?: boolean;
  homepageFeature?: boolean;
  sortBy?: "name" | "price" | "createdAt" | "popularity";
  sortOrder?: "asc" | "desc";
}

export interface PaginatedResponse<T> {
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
