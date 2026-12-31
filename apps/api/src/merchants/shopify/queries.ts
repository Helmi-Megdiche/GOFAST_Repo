/** Every operation the app runs at Shopify; `queries.test.ts` checks them against Shopify's schema. */
export const ORDER_QUERY = `query FastgoOrder($id: ID!) {
  order(id: $id) {
    name createdAt cancelledAt requiresShipping note phone displayFinancialStatus paymentGatewayNames
    totalOutstandingSet { shopMoney { amount currencyCode } }
    shippingAddress { name firstName lastName company phone address1 address2 zip city countryCodeV2 }
    billingAddress { phone }
    fulfillmentOrders(first: 20) { nodes { status deliveryMethod { methodType } } }
    lineItems(first: 100) { nodes { name unfulfilledQuantity requiresShipping weight { unit value } } }
  }
}`;

export const NEW_ORDERS_QUERY = `query FastgoNewOrders($query: String!, $after: String) {
  orders(first: 50, after: $after, query: $query, sortKey: UPDATED_AT) {
    nodes { legacyResourceId updatedAt }
    pageInfo { hasNextPage endCursor }
  }
}`;

export const FULFILLMENT_QUERY = `query FastgoFulfillments($id: ID!) {
  order(id: $id) {
    fulfillments(first: 20) { id status trackingInfo(first: 5) { number } events(first: 50) { nodes { status } } }
    fulfillmentOrders(first: 20) {
      nodes { id status deliveryMethod { methodType } supportedActions { action } assignedLocation { location { id } } }
    }
  }
}`;

export const CREATE_FULFILLMENT = `mutation FastgoFulfill($fulfillment: FulfillmentInput!) {
  fulfillmentCreate(fulfillment: $fulfillment) { fulfillment { id } userErrors { field } }
}`;

export const CREATE_EVENT = `mutation FastgoEvent($fulfillmentEvent: FulfillmentEventInput!) {
  fulfillmentEventCreate(fulfillmentEvent: $fulfillmentEvent) { fulfillmentEvent { id } userErrors { field } }
}`;
